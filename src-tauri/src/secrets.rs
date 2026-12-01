//! Database passwords for the data panel, kept in the macOS Keychain (one service per project).
//! Values are read only in Rust when a query runs; they never pass back to the webview.
use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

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

/// Read the named secrets of a project. Missing ones are skipped.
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
