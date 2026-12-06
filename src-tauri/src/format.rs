//! Format on save: the project's own formatter, only when the project says it uses one
//! (ruff or black in pyproject.toml / ruff.toml, a Prettier config). Never through a shell.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const PRETTIER_EXT: &[&str] = &["js", "jsx", "mjs", "cjs", "ts", "tsx", "css", "scss", "less", "json", "md", "html", "vue", "yaml", "yml"];

/// Folders from the file's own up to the project root.
fn up(file: &Path, root: &Path) -> Vec<PathBuf> {
    let mut out = vec![];
    let mut d = file.parent();
    while let Some(x) = d {
        out.push(x.to_path_buf());
        if x == root || !x.starts_with(root) { break; }
        d = x.parent();
    }
    out
}

fn find_bin(name: &str, dirs: &[PathBuf], root: &Path) -> Option<PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    let mut c: Vec<PathBuf> = dirs.iter().flat_map(|d| [d.join(".venv/bin").join(name), d.join("venv/bin").join(name)]).collect();
    c.push(root.join(".venv/bin").join(name));
    c.extend([home.join(".local/bin").join(name), PathBuf::from("/opt/homebrew/bin").join(name), PathBuf::from("/usr/local/bin").join(name)]);
    c.into_iter().find(|p| p.is_file())
}

/// Which formatter applies to `file`, and how to run it: (name, program, args before the path).
pub fn pick(file: &Path, root: &Path) -> Option<(&'static str, PathBuf, Vec<&'static str>)> {
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    let dirs = up(file, root);
    if ext == "py" || ext == "pyi" {
        for d in &dirs {
            let py = std::fs::read_to_string(d.join("pyproject.toml")).unwrap_or_default();
            if d.join("ruff.toml").is_file() || d.join(".ruff.toml").is_file() || py.contains("[tool.ruff") {
                return find_bin("ruff", &dirs, root).map(|b| ("ruff", b, vec!["format", "--quiet"]));
            }
            if py.contains("[tool.black") { return find_bin("black", &dirs, root).map(|b| ("black", b, vec!["--quiet"])); }
        }
        return None;
    }
    if PRETTIER_EXT.contains(&ext.as_str()) {
        for d in &dirs {
            let configured = std::fs::read_dir(d).map(|rd| rd.flatten().any(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with(".prettierrc") || n.starts_with("prettier.config.")
            })).unwrap_or(false)
                || std::fs::read_to_string(d.join("package.json")).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()).is_some_and(|v| v.get("prettier").is_some());
            if configured {
                let bin = dirs.iter().map(|x| x.join("node_modules/.bin/prettier")).find(|p| p.is_file())?;
                return Some(("Prettier", bin, vec!["--write", "--log-level", "warn"]));
            }
        }
    }
    None
}

/// The formatter that would run for `path` and the program it is: asked about once per project.
#[tauri::command]
pub fn format_which(root: String, path: String) -> Option<(String, String)> {
    pick(Path::new(&path), Path::new(&root)).map(|(n, b, _)| (n.to_string(), b.to_string_lossy().into_owned()))
}

/// Format `path` in place. Ok(None): no formatter for it. Ok(Some(name)): formatted by it.
#[tauri::command]
pub async fn format_file(root: String, path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = Path::new(&path);
        let meta = std::fs::symlink_metadata(file).map_err(|e| e.to_string())?;
        if !meta.is_file() { return Ok(None); }
        let root = Path::new(&root);
        let Some((name, bin, args)) = pick(file, root) else { return Ok(None) };
        let mut cmd = Command::new(&bin);
        cmd.args(&args).arg("--").arg(file).current_dir(file.parent().unwrap_or(root))
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped())
            // Prettier needs node, which apps started from Finder do not find on their own.
            .env("PATH", format!("/opt/homebrew/bin:/usr/local/bin:{}", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into())));
        let mut child = cmd.spawn().map_err(|e| format!("{name} could not start: {e}"))?;
        let start = Instant::now();
        loop {
            if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
                if s.success() { return Ok(Some(name.to_string())); }
                let mut err = String::new();
                if let Some(mut e) = child.stderr.take() { use std::io::Read; let _ = e.read_to_string(&mut err); }
                return Err(format!("{name}: {}", err.trim().lines().next().unwrap_or("could not format the file").chars().take(200).collect::<String>()));
            }
            if start.elapsed() > Duration::from_secs(10) { let _ = child.kill(); let _ = child.wait(); return Err(format!("{name} took too long; the file is saved unformatted.")); }
            std::thread::sleep(Duration::from_millis(40));
        }
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn picks_only_configured_formatters() {
        let base = std::env::temp_dir().join(format!("fawn-fmt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("src")).unwrap();
        let f = base.join("src/a.py");
        std::fs::write(&f, "x=1\n").unwrap();
        assert!(pick(&f, &base).is_none(), "no config: no formatter");
        std::fs::write(base.join("pyproject.toml"), "[tool.ruff]\nline-length = 100\n").unwrap();
        std::fs::create_dir_all(base.join(".venv/bin")).unwrap();
        std::fs::write(base.join(".venv/bin/ruff"), "").unwrap();
        let (name, bin, _) = pick(&f, &base).unwrap();
        assert_eq!(name, "ruff");
        assert_eq!(bin, base.join(".venv/bin/ruff"));
        let j = base.join("src/a.ts");
        std::fs::write(&j, "").unwrap();
        assert!(pick(&j, &base).is_none(), "no Prettier config");
        std::fs::write(base.join(".prettierrc"), "{}").unwrap();
        assert!(pick(&j, &base).is_none(), "config but no local prettier");
        std::fs::create_dir_all(base.join("node_modules/.bin")).unwrap();
        std::fs::write(base.join("node_modules/.bin/prettier"), "").unwrap();
        assert_eq!(pick(&j, &base).unwrap().0, "Prettier");
        let _ = std::fs::remove_dir_all(&base);
    }
}
