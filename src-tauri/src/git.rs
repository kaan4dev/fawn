use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

/// Git with a repository's own executable config switched off. Fawn runs git on its own every
/// few seconds, so a folder from a zip must not be able to run commands through its .git/config.
fn cmd(dir: &str) -> Command {
    let mut c = Command::new("/usr/bin/git");
    c.args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "diff.external=", "--no-optional-locks", "-C", dir])
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    c
}

/// Repos whose local config defines programs to run (filters, fsmonitor, textconv) are left alone.
fn risky(dir: &str) -> bool {
    let Some(top) = Command::new("/usr/bin/git").args(["--no-optional-locks", "-C", dir, "rev-parse", "--git-dir"]).env("GIT_CONFIG_NOSYSTEM", "1").output().ok()
        .filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()) else { return false };
    let git_dir = if Path::new(&top).is_absolute() { Path::new(&top).to_path_buf() } else { Path::new(dir).join(top) };
    let conf = std::fs::read_to_string(git_dir.join("config")).unwrap_or_default().to_ascii_lowercase();
    conf.lines().map(|l| l.trim().replace(' ', "")).any(|l| {
        l.starts_with("fsmonitor=") || l.starts_with("[filter") || l.starts_with("textconv=") || l.starts_with("sshcommand=")
            || l.starts_with("external=") || l.starts_with("[diff\"") || l.starts_with("pager=") || l.starts_with("editor=")
    })
}

fn git(dir: &str, args: &[&str]) -> Option<String> {
    if risky(dir) {
        return None;
    }
    let out = cmd(dir).args(args).output().ok()?;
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
        if risky(&dir) {
            return Err("This repository's git config runs programs, so Fawn does not run git in it.".to_string());
        }
        let tracked = git(&dir, &["ls-files", "--error-unmatch", "--", &name]).is_some();
        let out = if tracked {
            cmd(&dir).args(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", "--", &name]).output()
        } else {
            cmd(&dir).args(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", &name]).output()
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
    use super::{risky, web_url};

    #[test]
    fn refuses_repos_whose_config_runs_programs() {
        let dir = std::env::temp_dir().join(format!("fawn-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.to_str().unwrap();
        assert!(std::process::Command::new("/usr/bin/git").args(["init", "-q", d]).status().unwrap().success());
        assert!(!risky(d), "a fresh repo is fine");
        let conf = dir.join(".git/config");
        let base = std::fs::read_to_string(&conf).unwrap();
        std::fs::write(&conf, format!("{base}[remote \"origin\"]\n\turl = https://example.com/external-lib.git\n")).unwrap();
        assert!(!risky(d), "a remote that merely mentions 'external' is fine");
        std::fs::write(&conf, format!("{base}[core]\n\tfsmonitor = touch /tmp/pwned\n")).unwrap();
        assert!(risky(d), "fsmonitor runs a program");
        std::fs::write(&conf, format!("{base}[filter \"x\"]\n\tclean = sh -c id\n")).unwrap();
        assert!(risky(d), "filters run programs");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn remote_to_web() {
        assert_eq!(web_url("git@github.com:kaan4dev/fawn.git").as_deref(), Some("https://github.com/kaan4dev/fawn"));
        assert_eq!(web_url("https://github.com/kaan4dev/fawn.git").as_deref(), Some("https://github.com/kaan4dev/fawn"));
        assert_eq!(web_url("https://user:tok@github.com/a/b").as_deref(), Some("https://github.com/a/b"));
        assert_eq!(web_url("ssh://git@gitlab.com/group/sub/repo.git").as_deref(), Some("https://gitlab.com/group/sub/repo"));
        assert_eq!(web_url("/local/path/repo"), None);
    }
}
