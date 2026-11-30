//! Project secrets in the macOS Keychain. Values go from the Keychain straight into a
//! terminal's environment; they never pass through the webview, a file or a command line.
use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};
use std::io::Write;
use std::process::{Command, Stdio};

/// One Keychain service per project folder.
pub fn service(root: &str) -> String {
    format!("Fawn: {root}")
}

pub fn valid_name(n: &str) -> bool {
    let mut chars = n.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && n.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Read the named secrets of a project for a new terminal. Missing ones are skipped.
pub fn load(root: &str, names: &[String]) -> Vec<(String, String)> {
    let svc = service(root);
    names.iter().filter(|n| valid_name(n)).filter_map(|n| {
        let v = get_generic_password(&svc, n).ok()?;
        Some((n.clone(), String::from_utf8(v).ok()?))
    }).collect()
}

#[tauri::command]
pub fn secret_set(root: String, name: String, value: String) -> Result<(), String> {
    if !valid_name(&name) {
        return Err("Use letters, digits and underscores, starting with a letter, like DB_PASSWORD.".into());
    }
    if value.is_empty() || value.len() > 16 * 1024 {
        return Err("The value is empty or too long.".into());
    }
    set_generic_password(&service(&root), &name, value.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn secret_delete(root: String, name: String) -> Result<(), String> {
    match delete_generic_password(&service(&root), &name) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == -25300 => Ok(()), // already gone
        Err(e) => Err(e.to_string()),
    }
}

/// Copy a secret to the clipboard and clear it again after 45 seconds if it is still there.
#[tauri::command]
pub fn secret_copy(root: String, name: String) -> Result<(), String> {
    let value = get_generic_password(&service(&root), &name).map_err(|e| e.to_string())?;
    let mut child = Command::new("/usr/bin/pbcopy").stdin(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    child.stdin.take().ok_or("no stdin")?.write_all(&value).map_err(|e| e.to_string())?;
    child.wait().map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(45));
        let now = Command::new("/usr/bin/pbpaste").output().map(|o| o.stdout).unwrap_or_default();
        if now == value && let Ok(mut c) = Command::new("/usr/bin/pbcopy").stdin(Stdio::piped()).spawn() {
            let _ = c.stdin.take().map(|mut s| s.write_all(b""));
            let _ = c.wait();
        }
    });
    Ok(())
}

/// `KEY=value`, `export KEY="value"`, `KEY: value` and `- KEY: value` lines; comments skipped.
pub fn parse_env(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = vec![];
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches("- ").trim_start_matches("* ").trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some(i) = line.find(['=', ':']) else { continue };
        let key = line[..i].trim().trim_matches('`').trim_matches('*').trim();
        let mut val = line[i + 1..].trim().trim_matches('`').trim();
        if val.len() >= 2 && ((val.starts_with('"') && val.ends_with('"')) || (val.starts_with('\'') && val.ends_with('\''))) {
            val = &val[1..val.len() - 1];
        }
        // A value with "://" and spaces is prose about a URL, not a secret.
        let looks_like_value = !val.is_empty() && !(val.contains("://") && val.contains(' '));
        if valid_name(key) && looks_like_value {
            if let Some(slot) = out.iter_mut().find(|(k, _)| k == key) { slot.1 = val.to_string(); } else { out.push((key.to_string(), val.to_string())); }
        }
    }
    out
}

/// Import a .env-style file into the Keychain. Returns the names stored.
#[tauri::command]
pub fn secret_import(root: String, path: String) -> Result<Vec<String>, String> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 512 * 1024 {
        return Err("That file is too large to be a secrets file.".into());
    }
    let text = std::fs::read_to_string(&path).map_err(|_| "That file is not text.".to_string())?;
    let pairs = parse_env(&text);
    if pairs.is_empty() {
        return Err("No NAME=value lines found in that file.".into());
    }
    let svc = service(&root);
    for (k, v) in &pairs {
        set_generic_password(&svc, k, v.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(pairs.into_iter().map(|(k, _)| k).collect())
}

/// Replace secret values in terminal output with dots.
pub fn mask(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for s in secrets {
        if s.len() >= 4 && out.contains(s.as_str()) {
            out = out.replace(s.as_str(), "••••••");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(valid_name("DB_PASSWORD"));
        assert!(valid_name("_x1"));
        assert!(!valid_name("1ABC"));
        assert!(!valid_name("A-B"));
        assert!(!valid_name("A B"));
        assert!(!valid_name(""));
    }

    #[test]
    fn parses_env_and_markdown() {
        let text = "# db\nexport DB_PASSWORD=\"s3cr3t\"\nCH_HOST = ch.example.com\n- API_KEY: `abc123`\nnot a line\nURL=https://a.b/c\n// comment\nEMPTY=\n";
        let got = parse_env(text);
        assert_eq!(got, vec![
            ("DB_PASSWORD".into(), "s3cr3t".into()),
            ("CH_HOST".into(), "ch.example.com".into()),
            ("API_KEY".into(), "abc123".into()),
            ("URL".into(), "https://a.b/c".into()),
        ]);
    }

    #[test]
    fn masks_values() {
        assert_eq!(mask("pw is hunter22 ok", &["hunter22".into()]), "pw is •••••• ok");
        assert_eq!(mask("abc", &["ab".into()]), "abc", "too short to mask safely");
    }
}

#[cfg(test)]
mod keychain {
    /// Touches the real login Keychain, so it only runs when asked: cargo test -- --ignored
    #[test]
    #[ignore]
    fn round_trip() {
        let root = "/tmp/fawn-keychain-test";
        super::secret_set(root.into(), "FAWN_TEST".into(), "v4lue-ç".into()).unwrap();
        assert_eq!(super::load(root, &["FAWN_TEST".into(), "MISSING".into()]), vec![("FAWN_TEST".into(), "v4lue-ç".into())]);
        super::secret_delete(root.into(), "FAWN_TEST".into()).unwrap();
        assert!(super::load(root, &["FAWN_TEST".into()]).is_empty());
        super::secret_delete(root.into(), "FAWN_TEST".into()).unwrap(); // deleting twice is fine
    }
}
