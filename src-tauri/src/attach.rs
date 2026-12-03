//! Clipboard images and other things handed to an agent as a file path, plus iMessage
//! notifications. Everything uses tools macOS already has (pbcopy, screencapture, osascript).
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tauri::Manager;

/// Where pasted images are kept, pruned after a week.
fn attachments(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("attachments");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let week = std::time::Duration::from_secs(7 * 24 * 3600);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            if e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > week) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    Ok(dir)
}

fn stamp() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    format!("{now}")
}

/// A fresh file path for exported query results, in Fawn's data folder.
#[tauri::command]
pub fn export_path(app: tauri::AppHandle, ext: String) -> Result<String, String> {
    if !ext.chars().all(|c| c.is_ascii_alphanumeric()) || ext.is_empty() || ext.len() > 8 { return Err("Bad extension.".into()); }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("exports");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("query-{}.{ext}", stamp())).to_string_lossy().into_owned())
}

/// Text on the clipboard, and whether it holds an image instead.
#[derive(serde::Serialize)]
pub struct Clip { text: String, image: bool }

#[tauri::command]
pub async fn clipboard_read() -> Clip {
    tauri::async_runtime::spawn_blocking(|| {
        let text = Command::new("/usr/bin/pbpaste").output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        let image = text.is_empty() && Command::new("/usr/bin/osascript").args(["-e", "clipboard info"]).output()
            .map(|o| { let s = String::from_utf8_lossy(&o.stdout); s.contains("PNGf") || s.contains("TIFF") || s.contains("JPEG") })
            .unwrap_or(false);
        Clip { text, image }
    }).await.unwrap_or(Clip { text: String::new(), image: false })
}

#[tauri::command]
pub fn clipboard_write(text: String) -> Result<(), String> {
    let mut c = Command::new("/usr/bin/pbcopy").stdin(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    c.stdin.take().ok_or("no stdin")?.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    c.wait().map(|_| ()).map_err(|e| e.to_string())
}

/// Save the image on the clipboard as a PNG and return its path.
#[tauri::command]
pub async fn clipboard_image(app: tauri::AppHandle) -> Result<String, String> {
    let dir = attachments(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = dir.join(format!("pasted-{}.png", stamp()));
        let script = r#"on run argv
  set out to POSIX file (item 1 of argv)
  set png to the clipboard as «class PNGf»
  set f to open for access out with write permission
  set eof f to 0
  write png to f
  close access f
end run"#;
        let ok = Command::new("/usr/bin/osascript").arg("-e").arg(script).arg("--").arg(&path).output().map(|o| o.status.success()).unwrap_or(false);
        if ok && path.exists() { Ok(path.to_string_lossy().into_owned()) } else { Err("There is no image on the clipboard.".into()) }
    }).await.map_err(|e| e.to_string())?
}

/// Copy a file handed to a queued task or a to-do into Fawn's data folder (kept, unlike pasted
/// images, which go after a week), so the task still works after the original is deleted.
#[tauri::command]
pub fn keep_attachment(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let src = std::path::Path::new(&path);
    let meta = std::fs::metadata(src).map_err(|_| "That file no longer exists.".to_string())?;
    if !meta.is_file() { return Ok(path); } // folders are referred to where they are
    if meta.len() > 50 * 1024 * 1024 { return Ok(path); }
    let dir = attachments(&app)?.join("kept");
    if src.starts_with(&dir) { return Ok(path); }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name: String = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into())
        .chars().map(|c| if c.is_alphanumeric() || ".-_".contains(c) { c } else { '-' }).collect();
    let dest = dir.join(format!("{}-{name}", stamp()));
    std::fs::copy(src, &dest).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Files under `root` written since `since` (ms since epoch): what an agent's run touched.
#[tauri::command]
pub async fn files_changed_since(root: String, since: u64) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cutoff = std::time::UNIX_EPOCH + std::time::Duration::from_millis(since);
        let mut out = vec![];
        let walker = ignore::WalkBuilder::new(&root).hidden(false).git_ignore(true).require_git(false)
            .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | ".git" | "target" | "dist" | ".venv" | "__pycache__")))
            .build();
        for e in walker.flatten().take(50_000) {
            if e.file_type().is_some_and(|t| t.is_file()) && e.metadata().ok().and_then(|m| m.modified().ok()).is_some_and(|t| t > cutoff) {
                out.push(e.path().to_string_lossy().into_owned());
                if out.len() >= 200 { break; }
            }
        }
        out
    }).await.unwrap_or_default()
}

/// Send yourself an iMessage through the Messages app. Arguments, never spliced into the script.
#[tauri::command]
pub async fn send_imessage(to: String, text: String) -> Result<(), String> {
    let to = to.trim().to_string();
    let ok_addr = to.contains('@') || to.chars().filter(|c| c.is_ascii_digit()).count() >= 7;
    if !ok_addr || to.len() > 120 || text.len() > 2000 {
        return Err("Enter your phone number (with country code) or Apple ID email.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let script = r#"on run argv
  tell application "Messages"
    set svc to 1st account whose service type = iMessage
    send (item 2 of argv) to participant (item 1 of argv) of svc
  end tell
end run"#;
        let out = Command::new("/usr/bin/osascript").arg("-e").arg(script).arg("--").arg(&to).arg(&text).output().map_err(|e| e.to_string())?;
        if out.status.success() { return Ok(()); }
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-1743") { Err("Fawn is not allowed to use Messages. Allow it in System Settings › Privacy & Security › Automation.".into()) }
        else { Err(format!("Messages did not send it: {}", err.trim().chars().take(200).collect::<String>())) }
    }).await.map_err(|e| e.to_string())?
}
