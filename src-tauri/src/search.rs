//! Search across project files and past Claude / Codex conversations (⌘⇧F).
use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct FileHit { path: String, line: usize, text: String }

#[derive(Serialize)]
pub struct ChatHit { agent: &'static str, id: String, cwd: Option<String>, title: String, snippet: String, updated: u64 }

fn snippet(text: &str, needle: &str) -> String {
    // Work in characters throughout: lowercasing can change byte lengths (İ → i̇), so byte
    // offsets from a lowercased copy do not line up with the original text.
    let chars: Vec<char> = text.chars().collect();
    let want: Vec<char> = needle.chars().collect();
    let lower = |c: &char| c.to_lowercase().collect::<String>();
    let pos = (0..chars.len().saturating_sub(want.len().saturating_sub(1)))
        .find(|&i| chars[i..].iter().zip(&want).all(|(a, b)| lower(a) == b.to_lowercase().collect::<String>()) && i + want.len() <= chars.len())
        .unwrap_or(0);
    let from = pos.saturating_sub(50);
    let to = (pos + want.len() + 70).min(chars.len());
    let s: String = chars[from..to].iter().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    format!("{}{}{}", if from > 0 { "…" } else { "" }, s, if to < chars.len() { "…" } else { "" })
}

/// Case-insensitive search through text files of a project, honouring .gitignore.
#[tauri::command]
pub async fn search_files(root: String, query: String) -> Vec<FileHit> {
    let needle = query.to_lowercase();
    if needle.chars().count() < 2 { return vec![]; }
    tauri::async_runtime::spawn_blocking(move || {
        let mut hits = vec![];
        let walker = ignore::WalkBuilder::new(&root).hidden(true).git_ignore(true).require_git(false)
            .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | ".git" | "target" | "dist" | "build" | ".venv" | "__pycache__")))
            .build();
        for entry in walker.flatten() {
            if hits.len() >= 200 { break; }
            if !entry.file_type().is_some_and(|t| t.is_file()) { continue; }
            if entry.metadata().map(|m| m.len() > 1_000_000).unwrap_or(true) { continue; }
            let mut buf = vec![];
            if File::open(entry.path()).and_then(|mut f| f.read_to_end(&mut buf)).is_err() || buf.iter().take(4096).any(|&b| b == 0) { continue; }
            let text = String::from_utf8_lossy(&buf);
            for (i, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&needle) {
                    hits.push(FileHit { path: entry.path().to_string_lossy().into_owned(), line: i + 1, text: snippet(line, &needle) });
                    if hits.len() >= 200 { break; }
                }
            }
        }
        hits
    }).await.unwrap_or_default()
}

fn mtime(p: &Path) -> u64 {
    p.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn texts(v: &Value) -> Vec<String> {
    match v {
        Value::String(s) => vec![s.clone()],
        Value::Array(a) => a.iter().filter_map(|p| p.get("text").and_then(|t| t.as_str()).map(str::to_string)).collect(),
        _ => vec![],
    }
}

fn collect(dir: &Path, prefix: Option<&str>, out: &mut Vec<PathBuf>, depth: u8) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && depth < 5 { collect(&p, prefix, out, depth + 1); continue; }
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if name.ends_with(".jsonl") && prefix.is_none_or(|pre| name.starts_with(pre)) { out.push(p); }
    }
}

/// Past conversations of every project whose messages mention the query.
#[tauri::command]
pub async fn search_chats(query: String) -> Vec<ChatHit> {
    let needle = query.to_lowercase();
    if needle.chars().count() < 2 { return vec![]; }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return vec![] };
        let mut files: Vec<(PathBuf, &'static str)> = vec![];
        let mut c = vec![]; collect(&home.join(".claude/projects"), None, &mut c, 0);
        let mut x = vec![]; collect(&home.join(".codex/sessions"), Some("rollout-"), &mut x, 0);
        files.extend(c.into_iter().map(|p| (p, "claude")));
        files.extend(x.into_iter().map(|p| (p, "codex")));
        files.sort_by_cached_key(|(p, _)| std::cmp::Reverse(mtime(p)));
        files.truncate(500);
        let mut hits = vec![];
        for (p, agent) in files {
            if hits.len() >= 60 { break; }
            if p.metadata().map(|m| m.len() > 40_000_000).unwrap_or(true) { continue; }
            let Ok(f) = File::open(&p) else { continue };
            let (mut cwd, mut title, mut id, mut found) = (None::<String>, None::<String>, None::<String>, None::<String>);
            for line in BufReader::new(f).lines().map_while(Result::ok) {
                let lower_hit = found.is_none() && line.to_lowercase().contains(&needle);
                if cwd.is_some() && title.is_some() && !lower_hit && found.is_some() { break; }
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                let payload = v.get("payload").unwrap_or(&v);
                if cwd.is_none() { cwd = payload.get("cwd").or_else(|| v.get("cwd")).and_then(|c| c.as_str()).map(str::to_string); }
                if id.is_none() { id = v.get("sessionId").or_else(|| payload.get("id")).and_then(|c| c.as_str()).map(str::to_string); }
                let (role, content) = if agent == "claude" {
                    (v.get("type").and_then(|t| t.as_str()).unwrap_or(""), v.get("message").and_then(|m| m.get("content")))
                } else {
                    (payload.get("role").and_then(|t| t.as_str()).unwrap_or(""), payload.get("content"))
                };
                if role != "user" && role != "assistant" { continue; }
                for t in content.map(texts).unwrap_or_default() {
                    if t.trim_start().starts_with('<') { continue; }
                    if title.is_none() && role == "user" { title = Some(t.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect()); }
                    if found.is_none() && t.to_lowercase().contains(&needle) { found = Some(snippet(&t, &needle)); }
                }
            }
            if let (Some(snip), Some(id)) = (found, id.or_else(|| p.file_stem().map(|s| s.to_string_lossy().into_owned()))) {
                hits.push(ChatHit { agent, id, cwd, title: title.unwrap_or_else(|| "Conversation".into()), snippet: snip, updated: mtime(&p) });
            }
        }
        hits
    }).await.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    #[test]
    fn snippets_respect_characters() {
        // Multi-byte letters (Turkish dotted İ, ş, ğ) must never be cut in half.
        let s = super::snippet("Please change the İstanbul şube report before Friday", "şube");
        assert!(s.contains("şube"));
        let t = super::snippet(&("İİİİ ".repeat(30) + "target"), "target");
        assert!(t.contains("target") && t.starts_with('…'));
        let long = "x".repeat(200) + "needle" + &"y".repeat(200);
        let s = super::snippet(&long, "needle");
        assert!(s.starts_with('…') && s.ends_with('…') && s.contains("needle"));
    }
}

/// Files of a project, listed at most every 20 s (hovering many lines must not rescan iCloud).
type FileList = (String, std::time::Instant, std::sync::Arc<Vec<String>>);
static FILE_LISTS: std::sync::Mutex<Vec<FileList>> = std::sync::Mutex::new(Vec::new());

fn project_files(root: &str) -> std::sync::Arc<Vec<String>> {
    if let Some((_, at, list)) = FILE_LISTS.lock().unwrap().iter().find(|(r, _, _)| r == root)
        && at.elapsed().as_secs() < 20 { return list.clone(); }
    let mut files = vec![];
    // Not .gitignore: generated files (data/*.xlsx, out/) are exactly what agents mention.
    let walker = ignore::WalkBuilder::new(root).hidden(true).git_ignore(false).ignore(false).max_depth(Some(8))
        .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | ".git" | "target" | "dist" | ".venv" | "venv" | "__pycache__")))
        .build();
    for entry in walker.flatten() {
        if files.len() >= 100_000 { break; }
        if entry.file_type().is_some_and(|t| t.is_file()) { files.push(entry.path().to_string_lossy().into_owned()); }
    }
    let list = std::sync::Arc::new(files);
    let mut g = FILE_LISTS.lock().unwrap();
    g.retain(|(r, _, _)| r != root);
    if g.len() >= 8 { g.remove(0); }
    g.push((root.to_string(), std::time::Instant::now(), list.clone()));
    list
}

/// The file a relative path most likely means when it is not relative to the terminal's folder:
/// agents often write paths relative to a subfolder they worked in ("data/x.xlsx" for
/// "demo-dashboards/data/x.xlsx"). The shortest project file ending in "/<rel>" wins.
fn by_suffix(files: &[String], rel: &str) -> Option<String> {
    let rel = rel.trim_start_matches("./");
    if rel.is_empty() || rel.starts_with('/') || rel.starts_with("..") { return None; }
    let tail = format!("/{rel}");
    files.iter().filter(|f| f.ends_with(&tail)).min_by_key(|f| f.len()).cloned()
}

#[tauri::command]
pub async fn find_in_project(root: String, rels: Vec<String>) -> Vec<Option<String>> {
    if root.is_empty() || !Path::new(&root).is_dir() { return vec![None; rels.len()]; }
    tauri::async_runtime::spawn_blocking(move || {
        let files = project_files(&root);
        rels.iter().take(32).map(|r| by_suffix(&files, r)).collect()
    }).await.unwrap_or_default()
}

#[cfg(test)]
mod suffix_tests {
    #[test]
    fn a_path_relative_to_a_subfolder_is_found_and_the_shortest_wins() {
        let files: Vec<String> = ["/p/demo/data/x.xlsx", "/p/old/demo/data/x.xlsx", "/p/data2/x.xlsx", "/p/a/notes.md"].iter().map(|s| s.to_string()).collect();
        assert_eq!(super::by_suffix(&files, "data/x.xlsx").as_deref(), Some("/p/demo/data/x.xlsx"));
        assert_eq!(super::by_suffix(&files, "./notes.md").as_deref(), Some("/p/a/notes.md"));
        assert_eq!(super::by_suffix(&files, "ta/x.xlsx"), None); // whole names only
        assert_eq!(super::by_suffix(&files, "../x.xlsx"), None);
    }
}
