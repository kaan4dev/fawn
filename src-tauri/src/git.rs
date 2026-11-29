use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

fn git(dir: &str, args: &[&str]) -> Option<String> {
    let out = Command::new("/usr/bin/git").arg("-C").arg(dir).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[derive(Serialize)]
pub struct GitStatus {
    /// Repository root, or None when the folder is not inside a git repo.
    root: Option<String>,
    branch: Option<String>,
    /// Web page of the `origin` remote (GitHub, GitLab, ...), when there is one.
    web: Option<String>,
    /// Absolute path -> one of "modified", "added", "untracked", "deleted", "renamed".
    files: HashMap<String, &'static str>,
}

fn kind(x: u8, y: u8) -> &'static str {
    match (x, y) {
        (b'?', _) => "untracked",
        (b'A', _) | (_, b'A') => "added",
        (b'D', _) | (_, b'D') => "deleted",
        (b'R', _) | (_, b'R') => "renamed",
        _ => "modified",
    }
}

/// Changed files of the repo that contains `path`, for the file tree markers.
#[tauri::command]
pub async fn git_status(path: String) -> GitStatus {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(top) = git(&path, &["rev-parse", "--show-toplevel"]).map(|s| s.trim().to_string()) else {
            return GitStatus { root: None, branch: None, web: None, files: HashMap::new() };
        };
        let branch = git(&top, &["branch", "--show-current"]).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let mut files = HashMap::new();
        if let Some(out) = git(&top, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]) {
            let mut parts = out.split('\0');
            while let Some(entry) = parts.next() {
                if entry.len() < 4 {
                    continue;
                }
                let b = entry.as_bytes();
                let k = kind(b[0], b[1]);
                if k == "renamed" {
                    parts.next(); // the original name follows a rename
                }
                files.insert(Path::new(&top).join(&entry[3..]).to_string_lossy().into_owned(), k);
            }
        }
        let web = git(&top, &["remote", "get-url", "origin"]).and_then(|u| web_url(u.trim()));
        GitStatus { root: Some(top), branch, web, files }
    })
    .await
    .unwrap_or(GitStatus { root: None, branch: None, web: None, files: HashMap::new() })
}

/// What changed in one file since the last commit. Untracked files show as fully added.
#[tauri::command]
pub async fn git_diff(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let dir = p.parent().ok_or("no parent")?.to_string_lossy().into_owned();
        let name = p.file_name().ok_or("no name")?.to_string_lossy().into_owned();
        let tracked = git(&dir, &["ls-files", "--error-unmatch", "--", &name]).is_some();
        let out = if tracked {
            Command::new("/usr/bin/git").args(["-C", &dir, "diff", "--no-color", "HEAD", "--", &name]).output()
        } else {
            Command::new("/usr/bin/git").args(["-C", &dir, "diff", "--no-color", "--no-index", "--", "/dev/null", &name]).output()
        }
        .map_err(|e| e.to_string())?;
        // `diff --no-index` exits 1 when files differ, so the exit code is not an error signal here.
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// git@github.com:owner/repo.git or https://github.com/owner/repo.git -> https://github.com/owner/repo
fn web_url(remote: &str) -> Option<String> {
    let (host, path) = if let Some(rest) = remote.strip_prefix("git@") {
        rest.split_once(':')?
    } else if let Some(rest) = remote.strip_prefix("ssh://git@") {
        rest.split_once('/')?
    } else {
        let rest = remote.strip_prefix("https://").or_else(|| remote.strip_prefix("http://"))?;
        let rest = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest); // drop credentials
        rest.split_once('/')?
    };
    let host = host.split(':').next()?;
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(format!("https://{host}/{path}"))
}

#[cfg(test)]
mod tests {
    use super::web_url;

    #[test]
    fn remote_to_web() {
        assert_eq!(web_url("git@github.com:kaan4dev/fawn.git").as_deref(), Some("https://github.com/kaan4dev/fawn"));
        assert_eq!(web_url("https://github.com/kaan4dev/fawn.git").as_deref(), Some("https://github.com/kaan4dev/fawn"));
        assert_eq!(web_url("https://user:tok@github.com/a/b").as_deref(), Some("https://github.com/a/b"));
        assert_eq!(web_url("ssh://git@gitlab.com/group/sub/repo.git").as_deref(), Some("https://gitlab.com/group/sub/repo"));
        assert_eq!(web_url("/local/path/repo"), None);
    }
}
