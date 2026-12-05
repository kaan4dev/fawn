//! Find and replace across a project's text files (⌘⇧H). Finding never writes; replacing only
//! touches files inside the project that you ticked, and only valid UTF-8 text under 1 MB.
use regex::{NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Deserialize, Clone)]
pub struct Find {
    query: String,
    #[serde(default)]
    regex: bool,
    #[serde(default)]
    case: bool,
    #[serde(default)]
    word: bool,
}

#[derive(Serialize)]
pub struct Line { line: usize, before: String, after: String }

#[derive(Serialize)]
pub struct FileHits { path: String, count: usize, lines: Vec<Line> }

const MAX_FILE: u64 = 1_000_000;
const SKIP: [&str; 7] = ["node_modules", ".git", "target", "dist", "build", ".venv", "__pycache__"];

fn pattern(f: &Find) -> Result<Regex, String> {
    if f.query.is_empty() {
        return Err("Type something to find.".into());
    }
    let p = if f.regex { f.query.clone() } else { regex::escape(&f.query) };
    let p = if f.word { format!(r"\b(?:{p})\b") } else { p };
    RegexBuilder::new(&p).case_insensitive(!f.case).multi_line(true).size_limit(1 << 20).build()
        .map_err(|e| format!("That pattern is not valid: {}", e.to_string().lines().last().unwrap_or("")))
}

fn apply(re: &Regex, f: &Find, text: &str, with: &str) -> String {
    // Plain search: "$1" in the replacement is text, not a group.
    if f.regex { re.replace_all(text, with).into_owned() } else { re.replace_all(text, NoExpand(with)).into_owned() }
}

/// A file's text when it is something we may rewrite: a regular file, small, valid UTF-8, no NULs.
fn text_of(p: &Path) -> Option<String> {
    let m = std::fs::symlink_metadata(p).ok()?;
    if !m.file_type().is_file() || m.len() > MAX_FILE {
        return None;
    }
    let bytes = std::fs::read(p).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn clip(s: &str) -> String {
    let t = s.trim();
    if t.chars().count() > 160 { format!("{}…", t.chars().take(159).collect::<String>()) } else { t.to_string() }
}

/// Every match in the project, with each changed line as it is and as it would become.
#[tauri::command]
pub async fn find_in_files(root: String, find: Find, with: String) -> Result<Vec<FileHits>, String> {
    let re = pattern(&find)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = vec![];
        let mut total = 0;
        let walker = ignore::WalkBuilder::new(&root).hidden(true).git_ignore(true).require_git(false)
            .filter_entry(|e| !e.file_name().to_str().is_some_and(|n| SKIP.contains(&n)))
            .build();
        for entry in walker.flatten() {
            if out.len() >= 500 || total >= 5000 { break; }
            if !entry.file_type().is_some_and(|t| t.is_file()) { continue; }
            let Some(text) = text_of(entry.path()) else { continue };
            let count = re.find_iter(&text).count();
            if count == 0 { continue; }
            total += count;
            let lines = text.lines().enumerate().filter(|(_, l)| re.is_match(l)).take(20)
                .map(|(i, l)| Line { line: i + 1, before: clip(l), after: clip(&apply(&re, &find, l, &with)) })
                .collect();
            out.push(FileHits { path: entry.path().to_string_lossy().into_owned(), count, lines });
        }
        Ok(out)
    }).await.map_err(|e| e.to_string())?
}

/// Replace in the given files. Each must be inside `root`; it is rewritten through a temporary
/// file in the same folder, so a failure never leaves half a file. Returns files and matches changed.
#[tauri::command]
pub async fn replace_in_files(root: String, find: Find, with: String, files: Vec<String>) -> Result<(usize, usize), String> {
    let re = pattern(&find)?;
    tauri::async_runtime::spawn_blocking(move || {
        let base = std::fs::canonicalize(&root).map_err(|e| e.to_string())?;
        let (mut changed, mut count) = (0, 0);
        for f in files.iter().take(1000) {
            let Ok(real) = std::fs::canonicalize(f) else { continue };
            // Never through a link, never outside the project.
            let is_link = std::fs::symlink_metadata(f).map(|m| m.file_type().is_symlink()).unwrap_or(true);
            if is_link || !real.starts_with(&base) { continue; }
            let Some(text) = text_of(&real) else { continue };
            let n = re.find_iter(&text).count();
            if n == 0 { continue; }
            let next = apply(&re, &find, &text, &with);
            if next == text { continue; }
            let dir = real.parent().ok_or("no folder")?;
            let tmp = dir.join(format!(".{}.fawn-replace", real.file_name().unwrap_or_default().to_string_lossy()));
            let perms = std::fs::metadata(&real).map_err(|e| e.to_string())?.permissions();
            std::fs::write(&tmp, next.as_bytes()).map_err(|e| e.to_string())?;
            let _ = std::fs::set_permissions(&tmp, perms);
            if let Err(e) = std::fs::rename(&tmp, &real) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("{} could not be written: {e}", real.display()));
            }
            changed += 1;
            count += n;
        }
        Ok((changed, count))
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(query: &str, regex: bool, case: bool, word: bool) -> Find { Find { query: query.into(), regex, case, word } }

    #[test]
    fn plain_text_is_literal_and_case_insensitive_by_default() {
        let q = f("a.b", false, false, false);
        let re = pattern(&q).unwrap();
        assert_eq!(apply(&re, &q, "A.B axb a.b", "$1"), "$1 axb $1");
    }

    #[test]
    fn whole_words_case_and_groups() {
        let q = f("cat", false, true, true);
        assert_eq!(apply(&pattern(&q).unwrap(), &q, "cat catalog Cat", "dog"), "dog catalog Cat");
        let q = f(r"(\w+)@x", true, true, false);
        assert_eq!(apply(&pattern(&q).unwrap(), &q, "me@x", "$1@y"), "me@y");
        assert!(pattern(&f("(", true, false, false)).is_err());
        assert!(pattern(&f("", false, false, false)).is_err());
    }

    #[test]
    fn replaces_only_inside_the_project() {
        let dir = std::env::temp_dir().join(format!("fawn-replace-{}", std::process::id()));
        let out = std::env::temp_dir().join(format!("fawn-replace-out-{}.txt", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let inside = dir.join("a.txt");
        std::fs::write(&inside, "old old").unwrap();
        std::fs::write(&out, "old").unwrap();
        let root = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        let inside_s = std::fs::canonicalize(&inside).unwrap().to_string_lossy().into_owned();
        let out_s = std::fs::canonicalize(&out).unwrap().to_string_lossy().into_owned();
        let r = tauri::async_runtime::block_on(replace_in_files(root, f("old", false, false, false), "new".into(), vec![inside_s, out_s]));
        assert_eq!(r.unwrap(), (1, 2));
        assert_eq!(std::fs::read_to_string(&inside).unwrap(), "new new");
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "old");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&out);
    }
}
