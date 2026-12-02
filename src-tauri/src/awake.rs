//! Keep the Mac awake for a while (the display may still turn off), so agents keep working
//! while you are away. macOS's own `caffeinate` does the work; it also ends when Fawn quits.
use std::process::{Child, Command};
use std::sync::Mutex;

#[derive(Default)]
pub struct Awake(Mutex<Option<(Child, u64)>>);

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Seconds since the epoch when keeping awake ends; 0 when it is off.
#[tauri::command]
pub fn awake_status(state: tauri::State<'_, Awake>) -> u64 {
    let mut g = state.0.lock().unwrap();
    if let Some((child, until)) = g.as_mut() {
        if matches!(child.try_wait(), Ok(None)) && *until > now() { return *until; }
        *g = None;
    }
    0
}

/// Keep the system awake for `minutes` (1 minute to 24 hours), replacing any earlier request.
#[tauri::command]
pub fn awake_start(state: tauri::State<'_, Awake>, minutes: u64) -> Result<u64, String> {
    if !(1..=24 * 60).contains(&minutes) { return Err("Choose between 1 minute and 24 hours.".into()); }
    awake_stop(state.clone());
    let secs = minutes * 60;
    // -i: no idle sleep, -s: no system sleep on power, -w: end with Fawn. The display may sleep.
    let child = Command::new("/usr/bin/caffeinate")
        .args(["-i", "-s", "-t", &secs.to_string(), "-w", &std::process::id().to_string()])
        .spawn().map_err(|e| format!("Could not keep the Mac awake: {e}"))?;
    let until = now() + secs;
    *state.0.lock().unwrap() = Some((child, until));
    Ok(until)
}

#[tauri::command]
pub fn awake_stop(state: tauri::State<'_, Awake>) {
    if let Some((mut child, _)) = state.0.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}
