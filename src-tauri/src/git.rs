use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

/// Git with a repository's own executable config switched off. Fawn runs git on its own every
/// few seconds, so a folder from a zip must not be able to run commands through its .git/config.
fn cmd(dir: &str) -> Command {
    let mut c = Command::new("/usr/bin/git");
    c.args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "diff.external=", "-c", "log.showSignature=false",
        "-c", "core.pager=cat", "-c", "core.sshCommand=", "--no-optional-locks", "-C", dir])
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    c
}

/// Repos whose config defines programs to run are left alone. Git itself lists every setting
/// that applies (included files, `includeIf`, worktree config, all scopes) without running any
/// of them, so nothing can hide in a file the old text scan did not read.
fn risky(dir: &str) -> bool {
    let Ok(out) = Command::new("/usr/bin/git").args(["--no-optional-locks", "-C", dir, "config", "--list", "--show-scope", "--includes", "-z"])
        .env("GIT_CONFIG_NOSYSTEM", "1").output() else { return true };
    if !out.status.success() { return false; } // not a repository: git is not run on it anyway
    // Pairs of "scope", "key\nvalue". Only the repository's own settings (local, worktree and
    // what they include) can be hostile; your global ones are yours.
    let text = String::from_utf8_lossy(&out.stdout);
    let parts: Vec<&str> = text.split('\0').collect();
    parts.chunks(2).any(|p| matches!(p[0], "local" | "worktree") && p.get(1).is_some_and(|kv| risky_key(kv.split('\n').next().unwrap_or(""))))
}

/// Settings that name a program git may run on its own.
fn risky_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    (k.starts_with("filter.") && (k.ends_with(".clean") || k.ends_with(".smudge") || k.ends_with(".process")))
        || k.ends_with(".textconv") || (k.starts_with("diff.") && k.ends_with(".command")) || k == "diff.external"
        || k == "core.fsmonitor" || k == "core.sshcommand" || k == "core.pager" || k == "core.editor" || k == "core.hookspath"
        || (k.starts_with("gpg.") && k.ends_with("program")) || k == "log.showsignature" || k.starts_with("pager.")
        || k.starts_with("alias.") && k.contains('!') || k == "core.askpass" || k.starts_with("credential.") && k.ends_with(".helper") || k == "credential.helper"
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
        if let Some(out) = git(&top, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"]) {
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

/// The file as it was in the last commit, for the changed-line marks next to the editor.
/// `Some("")` for a file git does not track yet (every line is new), `None` outside a repository.
#[tauri::command]
pub async fn git_head_text(path: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let dir = p.parent()?.to_string_lossy().into_owned();
        let name = p.file_name()?.to_string_lossy().into_owned();
        git(&dir, &["rev-parse", "--show-toplevel"])?;
        if git(&dir, &["ls-files", "--error-unmatch", "--", &name]).is_none() {
            return Some(String::new());
        }
        // cat-file prints the stored blob as is: no textconv, no filters, no external programs.
        let out = cmd(&dir).args(["cat-file", "blob", &format!("HEAD:./{name}")]).output().ok()?;
        if !out.status.success() || out.stdout.len() > 2 * 1024 * 1024 || out.stdout.contains(&0) {
            return None;
        }
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .ok()
    .flatten()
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

#[derive(Serialize)]
pub struct Change {
    path: String,
    /// Relative to the repository root, for display.
    rel: String,
    status: &'static str,
    staged: bool,
}

/// Every changed file with whether it is staged, for the review panel.
#[tauri::command]
pub async fn git_changes(path: String) -> Result<Vec<Change>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git(&path, &["rev-parse", "--show-toplevel"]).map(|s| s.trim().to_string()).ok_or("Not a git repository.")?;
        let out = git(&top, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"]).ok_or("git status failed.")?;
        let mut list = vec![];
        let mut parts = out.split('\0');
        while let Some(e) = parts.next() {
            if e.len() < 4 { continue; }
            let b = e.as_bytes();
            let k = kind(b[0], b[1]);
            if k == "renamed" { parts.next(); }
            let rel = e[3..].to_string();
            list.push(Change { path: Path::new(&top).join(&rel).to_string_lossy().into_owned(), rel, status: k, staged: b[0] != b' ' && b[0] != b'?' });
        }
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Git commands the user asked for (stage, commit, push). Unlike the background checks these
/// run with the repository's own config and hooks, exactly as in a terminal.
fn user_git(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("/usr/bin/git").arg("-C").arg(dir).args(args).env("GIT_TERMINAL_PROMPT", "0").output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
    if out.status.success() { Ok(text) } else { Err(text.trim().chars().take(600).collect()) }
}

#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>, stage: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut args: Vec<&str> = if stage { vec!["add", "--"] } else { vec!["restore", "--staged", "--"] };
        args.extend(paths.iter().map(String::as_str));
        user_git(&root, &args).map(|_| ())
    }).await.map_err(|e| e.to_string())?
}

/// Throw away the changes to one file. New files go to the Trash rather than being deleted.
#[tauri::command]
pub async fn git_discard(root: String, path: String, untracked: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if untracked {
            let p = Path::new(&path);
            let trash = dirs::home_dir().ok_or("No home folder.")?.join(".Trash");
            let name = p.file_name().ok_or("No file name.")?.to_string_lossy().into_owned();
            let dest = crate::convert::unique(&trash, &name, "trashed");
            return std::fs::rename(p, dest).map_err(|e| e.to_string());
        }
        user_git(&root, &["restore", "--staged", "--worktree", "--source=HEAD", "--", &path]).map(|_| ())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn git_commit(root: String, message: String) -> Result<String, String> {
    if message.trim().is_empty() { return Err("Write a commit message first.".into()); }
    tauri::async_runtime::spawn_blocking(move || user_git(&root, &["commit", "-m", &message])).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn git_push(root: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || user_git(&root, &["push"])
        .map_err(|e| if e.contains("could not read Username") || e.contains("terminal prompts disabled") {
            "Git needs your credentials. Run git push once in a terminal to sign in.".to_string()
        } else { e }))
        .await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Summary {
    branch: Option<String>,
    changed: usize,
    ahead: u32,
    behind: u32,
    last_subject: Option<String>,
    /// Seconds since the epoch.
    last_time: Option<i64>,
}

/// Branch, pending changes and last commit, for the project overview.
#[tauri::command]
pub async fn git_summary(path: String) -> Option<Summary> {
    tauri::async_runtime::spawn_blocking(move || {
        let top = git(&path, &["rev-parse", "--show-toplevel"])?.trim().to_string();
        let branch = git(&top, &["branch", "--show-current"]).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let changed = git(&top, &["status", "--porcelain=v1", "--ignore-submodules=all"]).map(|s| s.lines().count()).unwrap_or(0);
        let (ahead, behind) = git(&top, &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])
            .and_then(|s| { let mut it = s.split_whitespace().map(|n| n.parse().unwrap_or(0)); Some((it.next()?, it.next()?)) })
            .unwrap_or((0, 0));
        let last = git(&top, &["log", "-1", "--format=%ct%x09%s"]);
        let (last_time, last_subject) = last.as_deref().and_then(|l| l.trim().split_once('\t'))
            .map(|(t, s)| (t.parse().ok(), Some(s.to_string()))).unwrap_or((None, None));
        Some(Summary { branch, changed, ahead, behind, last_subject, last_time })
    }).await.ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::{risky, valid_branch, web_url};

    #[test]
    fn branch_names() {
        let d = std::env::temp_dir();
        let d = d.to_str().unwrap();
        assert!(valid_branch(d, "feature/twb-outline").is_ok());
        for bad in ["-f", "--upload-pack=x", "a b", "a..b", "", "x\nmain", "HEAD~1", "a:b"] {
            assert!(valid_branch(d, bad).is_err(), "{bad}");
        }
    }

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
        // Hidden in an included file, or in the worktree config: still found.
        std::fs::write(dir.join(".git/evil.cfg"), "[filter \"y\"]\n\tclean = touch /tmp/pwned\n").unwrap();
        std::fs::write(&conf, format!("{base}[include]\n\tpath = evil.cfg\n")).unwrap();
        assert!(risky(d), "included files count");
        std::fs::write(&conf, format!("{base}[extensions]\n\tworktreeConfig = true\n")).unwrap();
        std::fs::write(dir.join(".git/config.worktree"), "[core]\n\tfsmonitor = touch /tmp/pwned\n").unwrap();
        assert!(risky(d), "worktree config counts");
        std::fs::write(&conf, format!("{base}[gpg]\n\tprogram = /tmp/evil\n[log]\n\tshowSignature = true\n")).unwrap();
        assert!(risky(d), "signature checks run a program");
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

/// A branch name you typed or picked: no options, no odd characters, and one git accepts.
fn valid_branch(dir: &str, name: &str) -> Result<(), String> {
    if name.is_empty() || name.starts_with('-') || name.len() > 200 || name.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("That is not a valid branch name.".into());
    }
    user_git(dir, &["check-ref-format", "--branch", name]).map(|_| ()).map_err(|_| "That is not a valid branch name.".into())
}

/// Git from the command palette, by name: only these, with checked arguments.
#[tauri::command]
pub async fn git_run(root: String, action: String, arg: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let arg = arg.unwrap_or_default();
        let creds = |e: String| if e.contains("could not read Username") || e.contains("terminal prompts disabled") || e.contains("Permission denied (publickey)") {
            "Git needs your credentials. Run the command once in a terminal to sign in.".to_string()
        } else { e };
        match action.as_str() {
            "branches" => user_git(&root, &["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes"]),
            "pull" => user_git(&root, &["pull", "--ff-only"]).map_err(creds).map_err(|e| if e.contains("Not possible to fast-forward") || e.contains("diverging") {
                "Your branch and the remote both have new commits. Merge or rebase them in a terminal.".to_string()
            } else { e }),
            "fetch" => user_git(&root, &["fetch", "--prune"]).map_err(creds),
            "push" => match user_git(&root, &["push"]) {
                // A new branch: publish it and remember where it goes.
                Err(e) if e.contains("has no upstream branch") => user_git(&root, &["push", "-u", "origin", "HEAD"]).map_err(creds),
                r => r.map_err(creds),
            },
            "commit-all" => {
                if arg.trim().is_empty() { return Err("Write a commit message first.".into()); }
                user_git(&root, &["add", "-A"])?;
                user_git(&root, &["commit", "-m", &arg])
            }
            "switch" => {
                // A remote branch ("origin/x") becomes a local one that tracks it.
                let local = arg.split_once('/').filter(|_| user_git(&root, &["show-ref", "--verify", "--quiet", &format!("refs/remotes/{arg}")]).is_ok()).map(|(_, b)| b.to_string()).unwrap_or(arg.clone());
                valid_branch(&root, &local)?;
                user_git(&root, &["switch", &local]).map_err(|e| if e.contains("would be overwritten") {
                    "You have changes that the other branch would overwrite. Commit or stash them first.".to_string()
                } else { e })
            }
            "create" => { valid_branch(&root, &arg)?; user_git(&root, &["switch", "-c", &arg]) }
            "stash" => user_git(&root, &["stash", "push", "--include-untracked", "-m", "Stashed from Fawn"]),
            "stash-pop" => user_git(&root, &["stash", "pop"]),
            "undo-commit" => user_git(&root, &["reset", "--soft", "HEAD~1"]),
            _ => Err("Unknown git action.".into()),
        }
    }).await.map_err(|e| e.to_string())?
}
