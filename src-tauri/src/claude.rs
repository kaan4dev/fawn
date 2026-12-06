//! "Edit with Claude" in the editor: one question to Claude Code in print mode, with no tools,
//! so it can only answer with text (it cannot read, run or change anything). Uses your own
//! Claude login; nothing extra to pay for.
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The running edit, so it can be cancelled.
static RUNNING: Mutex<Option<u32>> = Mutex::new(None);

fn claude_bin() -> Option<std::path::PathBuf> {
    let home = dirs::home_dir()?;
    [home.join(".local/bin/claude"), home.join(".claude/local/claude"), "/opt/homebrew/bin/claude".into(), "/usr/local/bin/claude".into()]
        .into_iter()
        .find(|p| p.is_file())
}

#[tauri::command]
pub async fn claude_edit(cwd: String, prompt: String) -> Result<String, String> {
    if prompt.len() > 400_000 { return Err("The file is too large to send.".into()); }
    let bin = claude_bin().ok_or("Claude Code is not installed. Install it from claude.com/code, then try again.")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new(bin);
        cmd.args(["-p", "--tools", "", "--output-format", "text", "--no-session-persistence", "--strict-mcp-config"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if std::path::Path::new(&cwd).is_dir() { cmd.current_dir(&cwd); }
        // Not a child of another agent session (see pty.rs).
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().starts_with("CLAUDE") { cmd.env_remove(&k); }
        }
        let mut child = cmd.spawn().map_err(|e| format!("Could not start Claude: {e}"))?;
        *RUNNING.lock().unwrap() = Some(child.id());
        let mut stdin = child.stdin.take().ok_or("No input.")?;
        std::thread::spawn(move || { let _ = stdin.write_all(prompt.as_bytes()); });
        let mut out = child.stdout.take().ok_or("No output.")?;
        let mut err = child.stderr.take().ok_or("No output.")?;
        let reader = std::thread::spawn(move || { let mut s = String::new(); let _ = out.read_to_string(&mut s); s });
        let ereader = std::thread::spawn(move || { let mut s = String::new(); let _ = err.read_to_string(&mut s); s });
        let start = Instant::now();
        let status = loop {
            if let Some(s) = child.try_wait().map_err(|e| e.to_string())? { break Some(s); }
            if start.elapsed() > Duration::from_secs(180) { let _ = child.kill(); let _ = child.wait(); break None; }
            std::thread::sleep(Duration::from_millis(100));
        };
        *RUNNING.lock().unwrap() = None;
        let text = reader.join().unwrap_or_default();
        let etext = ereader.join().unwrap_or_default();
        match status {
            None => Err("Claude took longer than 3 minutes. Try a smaller selection.".into()),
            Some(s) if s.success() => Ok(text),
            // Killed by Cancel.
            Some(s) if s.code().is_none() => Err("cancelled".into()),
            Some(_) => Err(etext.trim().lines().last().unwrap_or("Claude could not answer.").chars().take(300).collect()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn claude_edit_cancel() {
    if let Some(pid) = RUNNING.lock().unwrap().take() {
        unsafe { libc::kill(pid as i32, libc::SIGTERM); }
    }
}
