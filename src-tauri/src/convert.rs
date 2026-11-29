use std::path::{Path, PathBuf};
use std::process::Command;

const IMAGES: &[&str] = &["png", "jpg", "jpeg", "heic", "tiff", "tif", "gif", "bmp", "webp"];
/// Formats macOS `textutil` reads and writes.
const DOCS: &[&str] = &["txt", "rtf", "rtfd", "html", "htm", "doc", "docx", "odt", "wordml", "webarchive"];

fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

/// `name.ext` next to the source; `name 2.ext`, `name 3.ext`... if taken. Never overwrites.
pub fn unique(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let mut p = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{stem} {n}.{ext}"));
        n += 1;
    }
    p
}

#[tauri::command]
pub fn unique_path(path: String, ext: String) -> Result<String, String> {
    let p = Path::new(&path);
    let dir = p.parent().ok_or("No folder.")?;
    let stem = p.file_stem().ok_or("No name.")?.to_string_lossy();
    if !ext.chars().all(|c| c.is_ascii_alphanumeric()) || ext.is_empty() || ext.len() > 10 {
        return Err("Bad extension.".into());
    }
    Ok(unique(dir, &stem, &ext).to_string_lossy().into_owned())
}

/// Which built-in converter handles this pair, if any.
fn tool(from: &str, to: &str) -> Option<&'static str> {
    if IMAGES.contains(&from) && IMAGES.contains(&to) && to != "webp" && to != "jpeg" {
        Some("sips")
    } else if DOCS.contains(&from) && ["txt", "rtf", "html", "docx", "doc", "odt"].contains(&to) {
        Some("textutil")
    } else {
        None
    }
}

/// Targets the system tools can produce from a file of this type.
#[tauri::command]
pub fn native_targets(path: String) -> Vec<String> {
    let from = ext(Path::new(&path));
    let all = ["png", "jpg", "heic", "tiff", "gif", "bmp", "txt", "rtf", "html", "docx", "doc", "odt"];
    all.iter().filter(|t| **t != from && !(from == "jpeg" && **t == "jpg")).filter(|t| tool(&from, t).is_some()).map(|t| t.to_string()).collect()
}

/// Convert with macOS's own `sips` (images) or `textutil` (documents). Returns the new file.
#[tauri::command]
pub async fn convert_native(path: String, to: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = Path::new(&path);
        if !src.is_file() {
            return Err("The file no longer exists.".to_string());
        }
        let from = ext(src);
        let kind = tool(&from, &to).ok_or("This conversion is not supported.")?;
        let out = unique(src.parent().ok_or("No folder.")?, &src.file_stem().ok_or("No name.")?.to_string_lossy(), &to);
        let status = match kind {
            "sips" => {
                let fmt = match to.as_str() { "jpg" => "jpeg", "tif" => "tiff", t => t };
                Command::new("/usr/bin/sips").args(["-s", "format", fmt]).arg(src).arg("--out").arg(&out).output()
            }
            _ => Command::new("/usr/bin/textutil").args(["-convert", &to]).arg(src).arg("-output").arg(&out).output(),
        }
        .map_err(|e| e.to_string())?;
        if !status.status.success() || !out.exists() {
            let _ = std::fs::remove_file(&out);
            let why: String = String::from_utf8_lossy(&status.stderr).trim().chars().take(300).collect();
            return Err(if why.is_empty() { "The conversion failed.".into() } else { why });
        }
        Ok(out.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_tools() {
        assert_eq!(tool("heic", "jpg"), Some("sips"));
        assert_eq!(tool("docx", "txt"), Some("textutil"));
        assert_eq!(tool("txt", "md"), None);
        assert_eq!(tool("png", "webp"), None);
    }

    #[test]
    fn never_overwrites() {
        let dir = std::env::temp_dir().join(format!("fawn-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "x").unwrap();
        assert_eq!(unique(&dir, "a", "txt"), dir.join("a 2.txt"));
        assert_eq!(unique(&dir, "a", "md"), dir.join("a.md"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
