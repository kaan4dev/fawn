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

const MAX_TEXT: u64 = 2 * 1024 * 1024;

#[tauri::command]
pub fn read_text(path: String) -> Result<FileContent, String> {
    let p = Path::new(&path);
    let size = std::fs::metadata(p).map_err(|e| e.to_string())?.len();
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

/// Open with the default macOS app (Finder double-click behaviour).
#[tauri::command]
pub fn open_external(path: String) -> Result<(), String> {
    std::process::Command::new("/usr/bin/open").arg(&path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    std::process::Command::new("/usr/bin/open").args(["-R", &path]).spawn().map(|_| ()).map_err(|e| e.to_string())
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
