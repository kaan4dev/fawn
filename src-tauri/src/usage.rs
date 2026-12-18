//! Claude's plan usage (the 5-hour and weekly windows) for the bar in the sidebar, without asking
//! Claude anything: Claude Code hands it to its status line command. Fawn starts Claude with a
//! settings file whose status line is a tiny script that saves that input and prints nothing.
//! Your own status line, if you have one, is left alone (then there is no bar).
use serde_json::Value;
use std::path::PathBuf;
use tauri::Manager;

/// Saves each session's input (its context use, for the ring by the chat's model pill) and, when it
/// carries the usage windows (many updates do not), the latest one for the bar.
const SCRIPT: &str = "#!/bin/sh\n# Fawn: keeps Claude's plan and context usage for Fawn. Prints nothing.\nd=\"$(dirname \"$0\")\"\nt=\"$d/usage.json.$$\"\ncat > \"$t\"\ns=$(sed -n 's/.*\"session_id\" *: *\"\\([0-9a-fA-F-]\\{36\\}\\)\".*/\\1/p' \"$t\" | head -n 1)\nif [ -n \"$s\" ]; then mkdir -p \"$d/ctx\" && cp \"$t\" \"$d/ctx/$s.json.tmp\" && mv \"$d/ctx/$s.json.tmp\" \"$d/ctx/$s.json\"; fi\nif grep -q '\"rate_limits\"' \"$t\"; then mv \"$t\" \"$d/usage.json\"; else rm -f \"$t\"; fi\n";

fn dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let d = app.path().app_data_dir().ok()?.join("usage");
    std::fs::create_dir_all(&d).ok()?;
    Some(d)
}

/// You already have a status line: do not replace it.
fn own_status_line() -> bool {
    let Some(home) = dirs::home_dir() else { return true };
    ["settings.json", "settings.local.json"].iter().any(|f| {
        std::fs::read_to_string(home.join(".claude").join(f)).ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .is_some_and(|v| v.get("statusLine").is_some())
    })
}

/// The settings file to start Claude with, or None (your own status line, or no data folder).
#[tauri::command]
pub fn usage_settings(app: tauri::AppHandle) -> Option<String> {
    if own_status_line() { return None; }
    let d = dir(&app)?;
    let script = d.join("statusline.sh");
    if std::fs::read_to_string(&script).ok().as_deref() != Some(SCRIPT) {
        std::fs::write(&script, SCRIPT).ok()?;
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).ok()?; }
    }
    // Context records of sessions not seen for three days are of no use any more.
    if let Ok(list) = std::fs::read_dir(d.join("ctx")) {
        for f in list.flatten() {
            let old = f.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|e| e.as_secs() > 3 * 86400);
            if old { let _ = std::fs::remove_file(f.path()); }
        }
    }
    let settings = d.join("claude-settings.json");
    // Claude runs the command through a shell, and the path has a space ("Application Support"): quote it.
    let quoted = format!("'{}'", script.to_string_lossy().replace('\'', "'\\''"));
    let body = serde_json::json!({ "statusLine": { "type": "command", "command": quoted, "padding": 0 } }).to_string();
    if std::fs::read_to_string(&settings).ok().as_deref() != Some(body.as_str()) { std::fs::write(&settings, body).ok()?; }
    Some(settings.to_string_lossy().into_owned())
}

/// The latest usage Claude reported: { five_hour?, seven_day?, at } (at: seconds since the epoch).
#[tauri::command]
pub fn claude_usage(app: tauri::AppHandle) -> Option<Value> {
    let f = dir(&app)?.join("usage.json");
    let at = f.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).ok()?).ok()?;
    let r = v.get("rate_limits")?;
    let pick = |k: &str| r.get(k).filter(|w| w.get("used_percentage").is_some_and(Value::is_number)).cloned();
    Some(serde_json::json!({ "five_hour": pick("five_hour"), "seven_day": pick("seven_day"), "at": at }))
}

/// How full a session's context is: { used (percent), size (tokens), at }, from its last status line input.
#[tauri::command]
pub fn claude_context(app: tauri::AppHandle, session: String) -> Option<Value> {
    if session.len() != 36 || !session.chars().all(|c| c.is_ascii_hexdigit() || c == '-') { return None; }
    let f = dir(&app)?.join("ctx").join(format!("{session}.json"));
    let at = f.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).ok()?).ok()?;
    let c = v.get("context_window")?;
    Some(serde_json::json!({ "used": c.get("used_percentage")?.as_f64()?, "size": c.get("context_window_size").and_then(Value::as_u64), "at": at }))
}
