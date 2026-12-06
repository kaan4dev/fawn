//! Python virtual environments: a project's `.venv` is active in every new zsh terminal.
//! Fawn points zsh at a small set of startup files that first load the user's own
//! (.zshenv, .zprofile, .zshrc, .zlogin, unchanged) and then activate the environment.
//! The .zshrc also marks where each command starts and how it ended (OSC 6973 C and D), so
//! Fawn can offer to ask Claude about a command that failed.
use std::path::{Path, PathBuf};

/// The nearest `.venv` (or `venv`) from `cwd` up to `root`, if it has an activate script.
/// Walks up only inside the project; outside it (or without one), only the folder itself.
pub fn find(cwd: &Path, root: Option<&Path>) -> Option<PathBuf> {
    let inside = root.filter(|r| cwd.starts_with(r));
    let mut dir = Some(cwd);
    while let Some(d) = dir {
        for name in [".venv", "venv"] {
            let v = d.join(name);
            if v.join("bin/activate").is_file() { return Some(v); }
        }
        match inside { Some(r) if d != r => dir = d.parent(), _ => break }
    }
    None
}

/// The .venv a new terminal in `cwd` would activate, so the app can ask before allowing it.
#[tauri::command]
pub fn venv_path(cwd: String, root: Option<String>) -> Option<String> {
    find(Path::new(&cwd), root.as_deref().map(Path::new)).map(|p| p.to_string_lossy().into_owned())
}

const PROXY: &[(&str, &str)] = &[
    (".zshenv", "[ -f \"${FAWN_USER_ZDOTDIR:-$HOME}/.zshenv\" ] && source \"${FAWN_USER_ZDOTDIR:-$HOME}/.zshenv\"\n"),
    (".zprofile", "[ -f \"${FAWN_USER_ZDOTDIR:-$HOME}/.zprofile\" ] && source \"${FAWN_USER_ZDOTDIR:-$HOME}/.zprofile\"\n"),
    (".zshrc", "ZDOTDIR=\"${FAWN_USER_ZDOTDIR:-$HOME}\"\n[ -f \"$ZDOTDIR/.zshrc\" ] && source \"$ZDOTDIR/.zshrc\"\nif [ -n \"$FAWN_VENV\" ] && [ -f \"$FAWN_VENV/bin/activate\" ]; then source \"$FAWN_VENV/bin/activate\"; fi\nif [ -n \"$FAWN_BIN\" ]; then PATH=\"$FAWN_BIN:$PATH\"; fi\nunset FAWN_VENV FAWN_USER_ZDOTDIR\n\
if [ -n \"$FAWN_MARKS\" ]; then\n\
  __fawn_ran=\n\
  __fawn_preexec() { local c=\"${1//[[:cntrl:]]/ }\"; print -rn -- $'\\e]6973;C;'\"${c[1,600]}\"$'\\a'; __fawn_ran=1; }\n\
  __fawn_precmd() { local s=$?; [ -n \"$__fawn_ran\" ] && print -rn -- $'\\e]6973;D;'\"$s\"$'\\a'; __fawn_ran=; }\n\
  preexec_functions=(${preexec_functions[@]} __fawn_preexec)\n\
  precmd_functions=(__fawn_precmd ${precmd_functions[@]})\n\
fi\n\
unset FAWN_MARKS\n"),
    (".zlogin", "[ -f \"${FAWN_USER_ZDOTDIR:-$HOME}/.zlogin\" ] && source \"${FAWN_USER_ZDOTDIR:-$HOME}/.zlogin\"\n"),
];

/// Write (or refresh) the proxy startup files and return their folder.
pub fn zdotdir(data_dir: &Path) -> std::io::Result<PathBuf> {
    let dir = data_dir.join("zsh");
    std::fs::create_dir_all(&dir)?;
    for (name, body) in PROXY {
        let p = dir.join(name);
        if std::fs::read_to_string(&p).ok().as_deref() != Some(*body) { std::fs::write(p, body)?; }
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_nearest_environment_inside_the_project() {
        let base = std::env::temp_dir().join(format!("fawn-venv-{}", std::process::id()));
        let sub = base.join("etl/jobs");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(base.join(".venv/bin")).unwrap();
        std::fs::write(base.join(".venv/bin/activate"), "").unwrap();
        assert_eq!(find(&sub, Some(&base)), Some(base.join(".venv")));
        assert_eq!(find(&sub, None), None, "outside a project only the folder itself counts");
        assert_eq!(find(&base, None), Some(base.join(".venv")));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn proxies_source_the_users_files_first() {
        let rc = PROXY.iter().find(|(n, _)| *n == ".zshrc").unwrap().1;
        let user = rc.find("source \"$ZDOTDIR/.zshrc\"").unwrap();
        let venv = rc.find("bin/activate\"; fi").unwrap();
        assert!(user < venv);
    }

    #[test]
    fn never_walks_up_outside_the_project() {
        let base = std::env::temp_dir().join(format!("fawn-venv-out-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let p = base.join("proj");
        std::fs::create_dir_all(p.join("src")).unwrap();
        std::fs::create_dir_all(base.join("outside/a/b")).unwrap();
        std::fs::create_dir_all(base.join("outside/.venv/bin")).unwrap();
        std::fs::write(base.join("outside/.venv/bin/activate"), "").unwrap();
        assert_eq!(super::find(&base.join("outside/a/b"), Some(&p)), None);
        assert_eq!(super::find(&base.join("outside"), Some(&p)), Some(base.join("outside/.venv")), "the folder itself still counts (and is asked about)");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A real zsh, with an empty home: each command reports its start and its exit status.
    #[test]
    fn marks_commands_and_their_exit_status() {
        let base = std::env::temp_dir().join(format!("fawn-marks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let home = base.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let z = zdotdir(&base).unwrap();
        let out = std::process::Command::new("/bin/zsh").arg("-i")
            .env("ZDOTDIR", &z).env("FAWN_USER_ZDOTDIR", &home).env("HOME", &home).env("FAWN_MARKS", "1")
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped())
            .spawn().and_then(|mut c| { use std::io::Write; c.stdin.take().unwrap().write_all(b"false\necho hi\nexit\n")?; c.wait_with_output() }).unwrap();
        let all = String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
        assert!(all.contains("\x1b]6973;C;false\x07"), "{all:?}");
        assert!(all.contains("\x1b]6973;D;1\x07"), "{all:?}");
        assert!(all.contains("\x1b]6973;C;echo hi\x07") && all.contains("\x1b]6973;D;0\x07"), "{all:?}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
