use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Clone)]
pub struct Server {
    pid: i32,
    port: u16,
    command: String,
    cwd: Option<String>,
}

/// TCP ports the user's own processes are listening on (dev servers, notebooks, databases).
fn scan() -> Vec<Server> {
    let Ok(out) = Command::new("/usr/sbin/lsof").args(["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]).output() else {
        return vec![];
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut list: Vec<Server> = vec![];
    let (mut pid, mut cmd) = (0i32, String::new());
    for line in text.lines() {
        let (tag, val) = line.split_at(1.min(line.len()));
        match tag {
            "p" => pid = val.parse().unwrap_or(0),
            "c" => cmd = val.to_string(),
            "n" => {
                let Some(port) = val.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) else { continue };
                if pid > 0 && !list.iter().any(|s| s.pid == pid && s.port == port) {
                    let cwd = libproc::proc_pid::pidcwd(pid).ok().map(|p| p.to_string_lossy().into_owned());
                    list.push(Server { pid, port, command: cmd.clone(), cwd });
                }
            }
            _ => {}
        }
    }
    list.sort_by_key(|s| s.port);
    list
}

#[tauri::command]
pub async fn listening_servers() -> Vec<Server> {
    tauri::async_runtime::spawn_blocking(scan).await.unwrap_or_default()
}

/// Stop a server. Only a process that is currently listening can be stopped this way.
#[tauri::command]
pub async fn stop_server(pid: i32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if pid <= 1 || !scan().iter().any(|s| s.pid == pid) {
            return Err("That process is no longer listening.".to_string());
        }
        let ok = Command::new("/bin/kill").args(["-TERM", &pid.to_string()]).status().map(|s| s.success()).unwrap_or(false);
        if ok { Ok(()) } else { Err("Could not stop the process.".to_string()) }
    })
    .await
    .map_err(|e| e.to_string())?
}
