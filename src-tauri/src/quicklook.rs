use std::path::Path;
use std::process::Command;

fn existing(path: &str) -> Result<&Path, String> {
    let p = Path::new(path);
    if p.is_absolute() && p.exists() { Ok(p) } else { Err("The file no longer exists.".into()) }
}

/// A picture of almost any file (Pages, Keynote, PSD, fonts, 3D…) from macOS Quick Look.
#[tauri::command]
pub async fn quicklook(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = existing(&path)?;
        let dir = std::env::temp_dir().join(format!("fawn-ql-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let out = Command::new("/usr/bin/qlmanage").args(["-t", "-s", "1600", "-o"]).arg(&dir).arg(src).output();
        let png = std::fs::read_dir(&dir).ok()
            .and_then(|mut rd| rd.find_map(|e| e.ok().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "png"))))
            .and_then(|p| std::fs::read(p).ok());
        let _ = std::fs::remove_dir_all(&dir);
        out.map_err(|e| e.to_string())?;
        png.map(tauri::ipc::Response::new).ok_or_else(|| "Quick Look has no preview for this file.".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Files inside a zip or tar archive, without extracting anything.
#[tauri::command]
pub async fn archive_list(path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = existing(&path)?;
        let lower = path.to_ascii_lowercase();
        let out = if lower.ends_with(".zip") || lower.ends_with(".jar") || lower.ends_with(".apk") || lower.ends_with(".ipa") || lower.ends_with(".whl") {
            Command::new("/usr/bin/zipinfo").arg("-1").arg(src).output()
        } else {
            Command::new("/usr/bin/tar").arg("-tf").arg(src).output()
        }
        .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err("This archive could not be read.".into());
        }
        Ok(String::from_utf8_lossy(&out.stdout).lines().take(5000).map(str::to_string).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Rich text and older word processor files as HTML, via macOS textutil.
#[tauri::command]
pub async fn rich_html(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = existing(&path)?;
        let out = Command::new("/usr/bin/textutil").args(["-convert", "html", "-stdout", "-noload", "-nostore"]).arg(src).output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err("This document could not be read.".into());
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A property list (binary or XML) as readable XML.
#[tauri::command]
pub async fn plist_text(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = existing(&path)?;
        let out = Command::new("/usr/bin/plutil").args(["-convert", "xml1", "-o", "-", "--"]).arg(src).output().map_err(|e| e.to_string())?;
        if !out.status.success() { return Err("Not a property list.".into()); }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}
