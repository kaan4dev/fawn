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
    /// Process id of the foreground process: finds the Claude session running in this terminal.
    fg_pid: Option<i32>,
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
    /// The project folder (where to look for a .venv).
    project_root: Option<String>,
    /// The .venv the user allowed (zsh only). Used only if it is still the one `cwd` would use.
    venv: Option<String>,
    /// Send files that programs `open` to Fawn's preview.
    catch_open: Option<bool>,
}

#[tauri::command]
pub fn pty_spawn(app: AppHandle, state: State<'_, Ptys>, opts: Spawn, on_data: Channel<String>) -> Result<u32, String> {
    let Spawn { cols, rows, cwd, shell, project_root, venv, catch_open } = opts;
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
    use tauri::Manager;
    let data = app.path().app_data_dir().ok();
    let start = std::path::PathBuf::from(cwd_for_venv.clone().unwrap_or_default());
    let venv_dir = match venv {
        Some(allowed) if is_zsh => crate::venv::find(&start, project_root.as_deref().map(std::path::Path::new)).filter(|v| v.as_path() == std::path::Path::new(&allowed)),
        _ => None,
    };
    // `open file.md` from an agent lands in Fawn's preview (see inbox.rs). The folder goes first
    // in PATH; zsh gets it again after the user's own startup files, which may reorder PATH.
    let bin = if catch_open.unwrap_or(false) { data.as_deref().and_then(|d| crate::inbox::install(d).ok()) } else { None };
    if let Some((bin, inbox)) = &bin {
        cmd.env("FAWN_BIN", bin);
        cmd.env("FAWN_INBOX", inbox);
        let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".into());
        cmd.env("PATH", format!("{}:{path}", bin.to_string_lossy()));
    }
    // zsh always goes through Fawn's startup files: they mark where commands start and end.
    if is_zsh
        && let Some(z) = data.as_deref().and_then(|d| crate::venv::zdotdir(d).ok()) {
        cmd.env("FAWN_MARKS", "1");
        cmd.env("FAWN_USER_ZDOTDIR", std::env::var("ZDOTDIR").unwrap_or_else(|_| dirs::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()));
        cmd.env("ZDOTDIR", z);
        if let Some(v) = venv_dir { cmd.env("FAWN_VENV", v); }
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
                    let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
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

impl Ptys {
    /// (terminal id, shell pid) for every open terminal.
    pub fn shells(&self) -> Vec<(u32, i32)> {
        self.sessions.lock().unwrap().iter().filter_map(|(id, s)| Some((*id, s.child.process_id()? as i32))).collect()
    }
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
                fg_pid: fg,
            }
        })
        .collect()
}
