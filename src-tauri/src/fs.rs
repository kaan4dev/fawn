use serde::Serialize;
use std::io::Read;
use std::path::Path;

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: String,
    dir: bool,
    size: u64,
}

#[tauri::command]
pub fn home_dir() -> String {
    dirs::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_else(|| "/".into())
}

#[tauri::command]
pub fn list_dir(path: String, hidden: bool) -> Result<Vec<Entry>, String> {
    let mut out: Vec<Entry> = std::fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !hidden && name.starts_with('.') {
                return None;
            }
            // Follow symlinks so a linked folder behaves like a folder.
            let meta = std::fs::metadata(e.path()).ok();
            Some(Entry {
                path: e.path().to_string_lossy().into_owned(),
                dir: meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                size: meta.map(|m| m.len()).unwrap_or(0),
                name,
            })
        })
        .collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FileContent {
    Text { content: String, truncated: bool },
    Binary { size: u64 },
}

/// Large enough for big XML (Tableau .twb, exports): CodeMirror only draws what is on screen.
const MAX_TEXT: u64 = 64 * 1024 * 1024;

/// Only regular files are read: a device (`/dev/zero` behind a symlink) never ends and a named
/// pipe blocks on open, either of which would freeze the app.
fn regular(p: &Path) -> Result<u64, String> {
    let m = std::fs::metadata(p).map_err(|e| e.to_string())?;
    if !m.is_file() { return Err("Only regular files can be shown.".into()); }
    Ok(m.len())
}

#[tauri::command]
pub async fn read_text(path: String) -> Result<FileContent, String> {
    tauri::async_runtime::spawn_blocking(move || read_text_now(&path)).await.map_err(|e| e.to_string())?
}

fn read_text_now(path: &str) -> Result<FileContent, String> {
    let p = Path::new(path);
    let size = regular(p)?;
    let mut buf = Vec::with_capacity(size.min(MAX_TEXT) as usize);
    std::fs::File::open(p)
        .map_err(|e| e.to_string())?
        .take(MAX_TEXT)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.iter().take(8192).any(|&b| b == 0) {
        return Ok(FileContent::Binary { size });
    }
    Ok(FileContent::Text { content: String::from_utf8_lossy(&buf).into_owned(), truncated: size > MAX_TEXT })
}

/// Open a file or folder with its default macOS app (Finder double-click behaviour).
/// Only existing local paths: URLs and app bundles' URL schemes go through `open_url`.
#[tauri::command]
pub fn open_external(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_absolute() || !p.exists() {
        return Err("Not an existing file.".into());
    }
    std::process::Command::new("/usr/bin/open").arg("--").arg(&path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Open a web address in the default browser. Only http and https, nothing that can launch apps.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) || url.chars().any(|c| c.is_control() || c == ' ') {
        return Err("Only web addresses can be opened.".into());
    }
    std::process::Command::new("/usr/bin/open").arg(&url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// For each path: 0 missing, 1 file, 2 folder. Used to make paths printed in the terminal clickable.
#[tauri::command]
pub fn paths_exist(paths: Vec<String>) -> Vec<u8> {
    paths.iter().take(128).map(|p| {
        let p = Path::new(p);
        if p.is_file() { 1 } else if p.is_dir() { 2 } else { 0 }
    }).collect()
}

/// Modification time and size of a file, so the preview can notice when something else changes it.
#[tauri::command]
pub fn file_stamp(path: String) -> String {
    match std::fs::metadata(&path) {
        Ok(m) => {
            let t = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            format!("{t}:{}", m.len())
        }
        Err(_) => String::new(),
    }
}

/// Give a plain text file a new extension in the same folder (notes.txt → notes.md), for
/// turning it into Markdown. Only regular files, never over an existing file, never elsewhere.
#[tauri::command]
pub fn change_extension(path: String, ext: String) -> Result<String, String> {
    if !matches!(ext.as_str(), "md") {
        return Err("Fawn only turns text files into Markdown.".into());
    }
    let from = Path::new(&path);
    let meta = std::fs::symlink_metadata(from).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() {
        return Err("Only a regular file can be turned into Markdown.".into());
    }
    let to = from.with_extension(&ext);
    if to.exists() {
        return Err(format!("{} already exists. Rename one of them first.", to.file_name().unwrap_or_default().to_string_lossy()));
    }
    std::fs::rename(from, &to).map_err(|e| e.to_string())?;
    Ok(to.to_string_lossy().into_owned())
}

const MAX_BYTES: u64 = 100 * 1024 * 1024;

/// Raw file bytes for the spreadsheet and document editors.
#[tauri::command]
pub async fn read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let size = regular(Path::new(&path))?;
        if size > MAX_BYTES {
            return Err("The file is larger than 100 MB.".into());
        }
        // Read at most the limit even if the file grows meanwhile.
        let mut buf = Vec::with_capacity(size as usize);
        std::fs::File::open(&path).map_err(|e| e.to_string())?.take(MAX_BYTES + 1).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        if buf.len() as u64 > MAX_BYTES { return Err("The file is larger than 100 MB.".into()); }
        Ok(tauri::ipc::Response::new(buf))
    }).await.map_err(|e| e.to_string())?
}

/// Save bytes from an editor. The original is copied to Fawn's backups folder first.
#[tauri::command]
pub fn write_bytes(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    use tauri::Manager;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected file contents.".into());
    };
    let raw = request.headers().get("x-path").and_then(|v| v.to_str().ok()).ok_or("Missing path.")?;
    let path = percent_decode(raw).ok_or("Bad path.")?;
    let target = Path::new(&path);
    if !target.is_absolute() || target.is_dir() || !target.parent().is_some_and(|d| d.is_dir()) {
        return Err("Can only save into an existing folder.".into());
    }
    let mut backup = String::new();
    if target.exists() {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("backups");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let dest = dir.join(format!("{stamp}-{name}"));
        std::fs::copy(target, &dest).map_err(|e| format!("Could not back up the original: {e}"))?;
        backup = dest.to_string_lossy().into_owned();
    }
    // Write next to the target and rename, so a failed write never leaves a half file.
    // A fresh, unpredictable name created exclusively: a planted symlink cannot redirect the write.
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0) ^ (std::process::id() as u128) << 64;
    let tmp = target.with_file_name(format!(".{}.fawn-{:x}.tmp", target.file_name().unwrap_or_default().to_string_lossy(), nonce));
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).and_then(|_| f.sync_all()).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })?;
    }
    std::fs::rename(&tmp, target).map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })?;
    Ok(backup)
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn note_file(app: &tauri::AppHandle, root: &str) -> Result<std::path::PathBuf, String> {
    use std::hash::{Hash, Hasher};
    use tauri::Manager;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    root.hash(&mut h);
    let base: String = Path::new(root).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
        .chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(40).collect();
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("notes");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{base}-{:016x}.md", h.finish())))
}

/// Notes for a project live in Fawn's data folder, never inside the project.
#[tauri::command]
pub fn read_note(app: tauri::AppHandle, root: String) -> Result<(String, String), String> {
    let f = note_file(&app, &root)?;
    let text = std::fs::read_to_string(&f).unwrap_or_default();
    Ok((f.to_string_lossy().into_owned(), text))
}

#[tauri::command]
pub fn write_note(app: tauri::AppHandle, root: String, text: String) -> Result<(), String> {
    std::fs::write(note_file(&app, &root)?, text).map_err(|e| e.to_string())
}

fn state_file(app: &tauri::AppHandle, name: &str) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    if name.is_empty() || name.len() > 40 || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err("Bad state name.".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("state");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

/// Session data too large for localStorage (terminal scrollback), in Fawn's data folder.
#[tauri::command]
pub fn write_state(app: tauri::AppHandle, name: String, text: String) -> Result<(), String> {
    if text.len() > 40 * 1024 * 1024 {
        return Err("Session is too large to save.".into());
    }
    let f = state_file(&app, &name)?;
    let tmp = f.with_extension("tmp");
    std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, &f)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_state(app: tauri::AppHandle, name: String) -> Result<String, String> {
    Ok(std::fs::read_to_string(state_file(&app, &name)?).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    #[test]
    fn decodes_paths() {
        assert_eq!(super::percent_decode("/Users/a%20b/%C3%A7.xlsx").as_deref(), Some("/Users/a b/ç.xlsx"));
        assert_eq!(super::percent_decode("%zz"), None);
    }

    #[test]
    fn external_url_opener_rejects_non_web_schemes_and_controls() {
        assert!(super::open_url("file:///etc/passwd".into()).is_err());
        assert!(super::open_url("javascript:alert(1)".into()).is_err());
        assert!(super::open_url("https://example.com\nopen -a Calculator".into()).is_err());
    }
}

#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    std::process::Command::new("/usr/bin/open").args(["-R", "--", &path]).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Every file under `root` for ⌘O, honouring .gitignore. Capped so huge trees stay fast.
#[tauri::command]
pub async fn list_files(root: String) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        let walker = ignore::WalkBuilder::new(&root)
            .hidden(true)
            .git_ignore(true)
            .require_git(false)
            .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | ".git" | "target" | "dist" | "build" | ".venv" | "__pycache__")))
            .build();
        for entry in walker.flatten() {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                out.push(entry.path().to_string_lossy().into_owned());
                if out.len() >= 30_000 {
                    break;
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}
