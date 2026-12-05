//! Files for the phone: list a folder and read a file, only inside a project open in Fawn.
//! Paths are resolved with symlinks followed and must stay under the project's real folder,
//! so `../` and links that point elsewhere are refused.
use base64::Engine;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Text shown on a phone: big enough for any note or source file, small enough for a slow network.
const MAX_TEXT: u64 = 2 * 1024 * 1024;
const MAX_IMAGE: u64 = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 2000;

#[derive(Serialize, Debug)]
pub struct PhoneEntry {
    name: String,
    dir: bool,
    size: u64,
    /// Seconds since the epoch.
    modified: u64,
}

#[derive(Serialize, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PhoneFile {
    Text { content: String, truncated: bool, size: u64 },
    Image { mime: &'static str, data: String, size: u64 },
    Binary { size: u64 },
}

/// `rel` under `root`, or an error when it leaves the project.
pub fn inside(root: &str, rel: &str) -> Result<PathBuf, String> {
    if rel.contains('\0') || root.is_empty() { return Err("That path is not valid.".into()); }
    let base = std::fs::canonicalize(root).map_err(|_| "That project folder is gone.".to_string())?;
    let p = std::fs::canonicalize(base.join(rel.trim_start_matches('/'))).map_err(|_| "That file is gone.".to_string())?;
    if !p.starts_with(&base) { return Err("Only files inside the project can be opened.".into()); }
    Ok(p)
}

fn secs(m: &std::fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0)
}

fn list(root: &str, rel: &str) -> Result<Vec<PhoneEntry>, String> {
    let dir = inside(root, rel)?;
    let mut out: Vec<PhoneEntry> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') { return None; }
            let meta = std::fs::metadata(e.path()).ok()?;
            Some(PhoneEntry { dir: meta.is_dir(), size: meta.len(), modified: secs(&meta), name })
        })
        .take(MAX_ENTRIES)
        .collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

fn image_mime(p: &Path) -> Option<&'static str> {
    match p.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn read(root: &str, rel: &str) -> Result<PhoneFile, String> {
    let p = inside(root, rel)?;
    let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    // Only regular files: a device or a pipe would never finish.
    if !meta.is_file() { return Err("Only files can be opened.".into()); }
    let size = meta.len();
    if let Some(mime) = image_mime(&p) {
        if size > MAX_IMAGE { return Ok(PhoneFile::Binary { size }); }
        let bytes = std::fs::read(&p).map_err(|e| e.to_string())?;
        return Ok(PhoneFile::Image { mime, data: base64::engine::general_purpose::STANDARD.encode(bytes), size });
    }
    let mut buf = Vec::with_capacity(size.min(MAX_TEXT) as usize);
    std::fs::File::open(&p).map_err(|e| e.to_string())?.take(MAX_TEXT).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    if buf.iter().take(8192).any(|&b| b == 0) { return Ok(PhoneFile::Binary { size }); }
    Ok(PhoneFile::Text { content: String::from_utf8_lossy(&buf).into_owned(), truncated: size > MAX_TEXT, size })
}

#[tauri::command]
pub async fn phone_list(root: String, rel: String) -> Result<Vec<PhoneEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || list(&root, &rel)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn phone_read(root: String, rel: String) -> Result<PhoneFile, String> {
    tauri::async_runtime::spawn_blocking(move || read(&root, &rel)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_inside_the_project() {
        let t = std::env::temp_dir().join(format!("fawn-phonefs-{}", std::process::id()));
        let proj = t.join("proj");
        std::fs::create_dir_all(proj.join("docs")).unwrap();
        std::fs::write(proj.join("docs/a.md"), "# Hi").unwrap();
        std::fs::write(t.join("secret.txt"), "no").unwrap();
        std::fs::write(proj.join(".env"), "KEY=1").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(t.join("secret.txt"), proj.join("link.txt")).unwrap();
        let root = proj.to_string_lossy().to_string();

        assert!(matches!(read(&root, "docs/a.md"), Ok(PhoneFile::Text { ref content, .. }) if content == "# Hi"));
        assert!(matches!(read(&root, "/docs/a.md"), Ok(PhoneFile::Text { .. })), "a leading slash is still inside");
        assert!(read(&root, "../secret.txt").is_err(), "parent folder");
        assert!(read(&root, "docs/../../secret.txt").is_err());
        assert!(read(&root, "link.txt").is_err(), "a link out of the project");
        assert!(read(&root, &t.join("secret.txt").to_string_lossy()).is_err(), "an absolute path is joined, not taken");
        assert!(read(&root, "docs").is_err(), "a folder is not a file");
        assert!(list(&root, "..").is_err());

        let names: Vec<_> = list(&root, "").unwrap().into_iter().map(|e| (e.name, e.dir)).collect();
        assert_eq!(names[0], ("docs".to_string(), true), "folders first");
        assert!(!names.iter().any(|(n, _)| n == ".env"), "hidden files are not listed");
        let _ = std::fs::remove_dir_all(&t);
    }
}
