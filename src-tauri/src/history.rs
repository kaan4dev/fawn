//! Earlier versions of text files, kept by Fawn: before and after you save in the editor, when an
//! agent's run changed a file, and the first time a file opens. Lets you go back without git.
//! Stored in Fawn's data folder: history/<sha256 of the path>/<ms>-<source>.txt.
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_SIZE: u64 = 2 * 1024 * 1024;
const MAX_VERSIONS: usize = 40;
const MAX_AGE_DAYS: u64 = 30;
const SOURCES: &[&str] = &["opened", "before", "saved", "claude", "codex", "agent", "restore"];

#[derive(serde::Serialize)]
pub struct Version { id: String, at: u64, source: String, size: u64 }

fn dir_for(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let h: String = Sha256::digest(path.as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect();
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("history").join(h))
}

fn versions(dir: &Path) -> Vec<(String, u64, String, u64)> {
    let mut v: Vec<_> = std::fs::read_dir(dir).map(|rd| rd.flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        let (at, source) = parse_id(&name)?;
        Some((name, at, source, e.metadata().map(|m| m.len()).unwrap_or(0)))
    }).collect()).unwrap_or_default();
    v.sort_by_key(|x| std::cmp::Reverse(x.1));
    v
}

/// "1765000000000-claude.txt" → (time, source). Anything else is not a version.
pub fn parse_id(id: &str) -> Option<(u64, String)> {
    let stem = id.strip_suffix(".txt")?;
    let (ms, source) = stem.split_once('-')?;
    if !SOURCES.contains(&source) { return None; }
    Some((ms.parse().ok()?, source.to_string()))
}

/// The file's text, if it is a regular text file small enough to keep.
fn text_of(path: &str) -> Option<Vec<u8>> {
    let m = std::fs::symlink_metadata(path).ok()?;
    if !m.is_file() || m.len() > MAX_SIZE { return None; }
    let b = std::fs::read(path).ok()?;
    (!b.iter().take(8192).any(|&c| c == 0)).then_some(b)
}

#[tauri::command]
pub async fn history_snapshot(app: tauri::AppHandle, path: String, source: String, only_first: Option<bool>) -> Result<bool, String> {
    if !SOURCES.contains(&source.as_str()) || !path.starts_with('/') { return Err("Not allowed.".into()); }
    let dir = dir_for(&app, &path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(bytes) = text_of(&path) else { return Ok(false) };
        let list = versions(&dir);
        if only_first.unwrap_or(false) && !list.is_empty() { return Ok(false); }
        // Same as the newest version: nothing new to keep.
        if let Some(newest) = list.first() && std::fs::read(dir.join(&newest.0)).ok().as_deref() == Some(&bytes[..]) { return Ok(false); }
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let _ = std::fs::write(dir.join("path"), &path);
        let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        std::fs::write(dir.join(format!("{ms}-{source}.txt")), &bytes).map_err(|e| e.to_string())?;
        // Old and surplus versions go.
        let cutoff = ms.saturating_sub(MAX_AGE_DAYS * 24 * 3600 * 1000);
        for (i, (name, at, _, _)) in versions(&dir).into_iter().enumerate() {
            if i >= MAX_VERSIONS || at < cutoff { let _ = std::fs::remove_file(dir.join(name)); }
        }
        Ok(true)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn history_list(app: tauri::AppHandle, path: String) -> Result<Vec<Version>, String> {
    let dir = dir_for(&app, &path)?;
    Ok(versions(&dir).into_iter().map(|(id, at, source, size)| Version { id, at, source, size }).collect())
}

#[tauri::command]
pub fn history_read(app: tauri::AppHandle, path: String, id: String) -> Result<String, String> {
    if parse_id(&id).is_none() || id.contains('/') { return Err("Not a version.".into()); }
    let p = dir_for(&app, &path)?.join(&id);
    std::fs::read(p).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|_| "That version is gone.".into())
}

#[cfg(test)]
mod tests {
    use super::parse_id;
    #[test]
    fn ids() {
        assert_eq!(parse_id("1765000000000-claude.txt"), Some((1765000000000, "claude".into())));
        assert_eq!(parse_id("1-saved.txt"), Some((1, "saved".into())));
        assert!(parse_id("../x-saved.txt").is_none() && parse_id("1-evil.txt").is_none() && parse_id("path").is_none());
    }
}
