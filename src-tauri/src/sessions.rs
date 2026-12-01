use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
pub struct Session {
    agent: &'static str,
    id: String,
    title: String,
    /// Last write, milliseconds since the epoch.
    updated: u64,
}

fn mtime(p: &Path) -> u64 {
    p.metadata().and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn clean_title(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t.starts_with('<') {
        return None; // command wrappers, environment context, caveats
    }
    let one: String = t.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(if one.chars().count() > 90 { one.chars().take(89).collect::<String>() + "…" } else { one })
}

fn text_of(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => clean_title(s),
        Value::Array(parts) => parts.iter().find_map(|p| p.get("text").and_then(|t| t.as_str()).and_then(clean_title)),
        _ => None,
    }
}

/// Newest files first, at most `limit`.
fn newest(mut files: Vec<PathBuf>, limit: usize) -> Vec<PathBuf> {
    files.sort_by_cached_key(|p| std::cmp::Reverse(mtime(p)));
    files.truncate(limit);
    files
}

fn claude(root: &str, home: &Path) -> Vec<Session> {
    // Claude Code keeps a folder per working directory, every non-alphanumeric character turned into '-'.
    let key: String = root.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let dir = home.join(".claude/projects").join(key);
    let Ok(rd) = std::fs::read_dir(&dir) else { return vec![] };
    let files = rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect();
    newest(files, 40).into_iter().filter_map(|p| {
        let id = p.file_stem()?.to_string_lossy().into_owned();
        let title = BufReader::new(File::open(&p).ok()?).lines().take(400).flatten().find_map(|l| {
            let v: Value = serde_json::from_str(&l).ok()?;
            match v.get("type")?.as_str()? {
                "summary" => v.get("summary")?.as_str().and_then(clean_title),
                "user" => text_of(v.get("message")?.get("content")?),
                _ => None,
            }
        })?;
        Some(Session { agent: "claude", id, title, updated: mtime(&p) })
    }).collect()
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>, depth: u8) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && depth < 4 { walk(&p, out, depth + 1); }
        else if p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("rollout-")) { out.push(p); }
    }
}

fn codex(root: &str, home: &Path) -> Vec<Session> {
    let mut files = vec![];
    walk(&home.join(".codex/sessions"), &mut files, 0);
    newest(files, 400).into_iter().filter_map(|p| {
        let mut lines = BufReader::new(File::open(&p).ok()?).lines().take(200).flatten();
        let meta: Value = serde_json::from_str(&lines.next()?).ok()?;
        let payload = meta.get("payload")?;
        let cwd = payload.get("cwd")?.as_str()?;
        if cwd != root && !cwd.starts_with(&format!("{root}/")) { return None; }
        let id = payload.get("id")?.as_str()?.to_string();
        let title = lines.find_map(|l| {
            let v: Value = serde_json::from_str(&l).ok()?;
            let pl = v.get("payload")?;
            if pl.get("type")?.as_str()? != "message" || pl.get("role")?.as_str()? != "user" { return None; }
            text_of(pl.get("content")?)
        })?;
        Some(Session { agent: "codex", id, title, updated: mtime(&p) })
    }).take(40).collect()
}

/// Past Claude and Codex conversations started in this project, newest first.
#[tauri::command]
pub async fn agent_sessions(root: String) -> Vec<Session> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return vec![] };
        let mut all = claude(&root, &home);
        all.extend(codex(&root, &home));
        all.sort_by_key(|s| std::cmp::Reverse(s.updated));
        all
    })
    .await
    .unwrap_or_default()
}

/// Session ids are passed to a shell, so only allow the characters real ids use.
#[tauri::command]
pub fn valid_session_id(id: String) -> bool {
    !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
    use super::valid_session_id;

    #[test]
    fn session_ids_allow_only_the_shell_safe_agent_alphabet() {
        assert!(valid_session_id("abc-123_X".into()));
        assert!(!valid_session_id("".into()));
        assert!(!valid_session_id("abc; touch /tmp/pwned".into()));
        assert!(!valid_session_id("é".into()));
        assert!(!valid_session_id("x".repeat(81)));
    }
}
