use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct Ptys {
    next: AtomicU32,
    sessions: Mutex<HashMap<u32, Session>>,
}

#[derive(Serialize, Clone)]
pub struct PtyInfo {
    id: u32,
    cwd: Option<String>,
    /// Name of the foreground process (e.g. "zsh", "claude", "codex", "vim").
    fg: Option<String>,
    /// Executable path of the foreground process; `claude` runs as ".../claude/versions/2.x.y".
    fg_path: Option<String>,
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// How to start a terminal.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spawn {
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    /// Custom login shell; must be listed in /etc/shells.
    shell: Option<String>,
    /// Names of project secrets to load from the Keychain, and the project they belong to.
    secrets: Option<Vec<String>>,
    secret_root: Option<String>,
    /// Activate the project's .venv in this terminal (zsh only).
    venv: Option<bool>,
}

#[tauri::command]
pub fn pty_spawn(app: AppHandle, state: State<'_, Ptys>, opts: Spawn, on_data: Channel<String>) -> Result<u32, String> {
    let Spawn { cols, rows, cwd, shell, secrets, secret_root, venv } = opts;
    let is_zsh = shell.as_deref().filter(|s| !s.is_empty()).map(|s| s.ends_with("/zsh"))
        .unwrap_or_else(|| std::env::var("SHELL").map(|s| s.ends_with("/zsh")).unwrap_or(true));
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;

    // A custom shell must be one the system lists as a login shell.
    let mut cmd = match shell.filter(|s| !s.is_empty()) {
        Some(sh) => {
            let allowed = std::fs::read_to_string("/etc/shells").unwrap_or_default();
            if !allowed.lines().any(|l| l.trim() == sh) {
                return Err(format!("{sh} is not listed in /etc/shells."));
            }
            let mut c = CommandBuilder::new(&sh);
            c.arg("-l");
            c
        }
        None => CommandBuilder::new_default_prog(),
    };
    let dir_for_secrets = secret_root.clone();
    let cwd_for_venv = cwd.clone();
    let dir = cwd
        .filter(|d| std::path::Path::new(d).is_dir())
        .or_else(|| dirs::home_dir().map(|h| h.to_string_lossy().into_owned()));
    if let Some(d) = dir {
        cmd.cwd(d);
    }
    // Fawn may have been started from inside another tool's terminal (an AI agent, VS Code,
    // iTerm). Its session markers and tokens must not leak into Fawn's shells: Claude Code, for
    // one, would think it is a child session and stop saving its conversations.
    for (key, _) in std::env::vars_os() {
        let k = key.to_string_lossy();
        if k.starts_with("CLAUDE") || k.starts_with("CODEX_") || k.starts_with("VSCODE_") || k.starts_with("ITERM")
            || k.starts_with("TERM_SESSION") || k == "TERM_PROGRAM_VERSION" || k.starts_with("WARP_") || k.starts_with("GHOSTTY")
            || k == "__CFBundleIdentifier" || k == "TMUX" || k == "TMUX_PANE" || k == "STY" {
            cmd.env_remove(&key);
        }
    }
    cmd.env("TERM", "xterm-256color");
    if venv.unwrap_or(false) && is_zsh {
        let start = std::path::PathBuf::from(cwd_for_venv.clone().unwrap_or_default());
        if let Some(v) = crate::venv::find(&start, secret_root.as_deref().map(std::path::Path::new)) {
            use tauri::Manager;
            if let Ok(z) = app.path().app_data_dir().map_err(|e| e.to_string()).and_then(|d| crate::venv::zdotdir(&d).map_err(|e| e.to_string())) {
                cmd.env("FAWN_USER_ZDOTDIR", std::env::var("ZDOTDIR").unwrap_or_else(|_| dirs::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()));
                cmd.env("ZDOTDIR", z);
                cmd.env("FAWN_VENV", v);
            }
        }
    }
    // Project secrets from the Keychain become environment variables of this terminal only.
    let mut masks: Vec<String> = vec![];
    if let (Some(names), Some(root)) = (secrets.as_ref(), dir_for_secrets.as_ref()) {
        for (k, v) in crate::secrets::load(root, names) {
            cmd.env(&k, &v);
            masks.push(v);
        }
    }
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Fawn");
    // Apps launched from Finder get no locale; without it zsh mangles UTF-8 (ç, ş, ğ...).
    if std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;

    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    state
        .sessions
        .lock()
        .unwrap()
        .insert(id, Session { master: pair.master, writer, child });

    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        // Bytes of a UTF-8 sequence split across two reads.
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) if e.error_len().is_none() => e.valid_up_to(),
                        Err(_) => pending.len(), // truly invalid bytes: let lossy decode handle it
                    };
                    let mut text = String::from_utf8_lossy(&pending[..valid]).into_owned();
                    if !masks.is_empty() {
                        text = crate::secrets::mask(&text, &masks);
                    }
                    pending.drain(..valid);
                    if !text.is_empty() && on_data.send(text).is_err() {
                        break;
                    }
                }
            }
        }
        let _ = app.emit("pty-exit", id);
    });

    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<'_, Ptys>, id: u32, data: String) -> Result<(), String> {
    let mut map = state.sessions.lock().unwrap();
    let s = map.get_mut(&id).ok_or("no such pty")?;
    s.writer.write_all(data.as_bytes()).map_err(err)?;
    s.writer.flush().map_err(err)
}

#[tauri::command]
pub fn pty_resize(state: State<'_, Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.sessions.lock().unwrap();
    let s = map.get(&id).ok_or("no such pty")?;
    s.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)
}

#[tauri::command]
pub fn pty_kill(state: State<'_, Ptys>, id: u32) {
    if let Some(mut s) = state.sessions.lock().unwrap().remove(&id) {
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
}

#[tauri::command]
pub fn pty_kill_all(state: State<'_, Ptys>) {
    for (_, mut s) in state.sessions.lock().unwrap().drain() {
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
}

fn proc_name(pid: i32) -> Option<String> {
    libproc::proc_pid::name(pid).ok().filter(|n| !n.is_empty())
}

fn proc_cwd(pid: i32) -> Option<String> {
    libproc::proc_pid::pidcwd(pid)
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

/// Cheap poll used for tab titles and for the explorer following the active tab.
#[tauri::command]
pub fn pty_info(state: State<'_, Ptys>) -> Vec<PtyInfo> {
    let map = state.sessions.lock().unwrap();
    map.iter()
        .map(|(id, s)| {
            let shell = s.child.process_id().map(|p| p as i32);
            let fg = s.master.process_group_leader();
            // Prefer the foreground process's cwd (e.g. `claude` started elsewhere), fall back to the shell.
            let cwd = fg.and_then(proc_cwd).or_else(|| shell.and_then(proc_cwd));
            let pid = fg.or(shell);
            PtyInfo {
                id: *id,
                cwd,
                fg: pid.and_then(proc_name),
                fg_path: pid.and_then(|p| libproc::proc_pid::pidpath(p).ok()),
            }
        })
        .collect()
}
