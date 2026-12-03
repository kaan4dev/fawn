//! What runs inside Fawn's terminals (agents, dev servers, background shells) and how much
//! memory it takes, plus the Mac's memory pressure. Uses `ps`, `sysctl` and `memory_pressure`,
//! which macOS ships.
use crate::pty::Ptys;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::process::Command;
use tauri::State;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Proc {
    pub pty: u32,
    pub pid: i32,
    pub depth: u32,
    /// Resident memory in MB.
    pub mb: u64,
    /// Seconds since it started.
    pub secs: u64,
    pub command: String,
}

#[derive(Serialize)]
pub struct Procs {
    pub rows: Vec<Proc>,
    /// Percentage of memory macOS considers free (memory_pressure); -1 when unknown.
    pub free_pct: i32,
    pub swap_mb: u64,
    pub total_mb: u64,
}

/// "1-02:03:04", "02:03:04" or "03:04" → seconds.
fn etime(s: &str) -> u64 {
    let (days, rest) = s.split_once('-').map_or((0, s), |(d, r)| (d.parse().unwrap_or(0), r));
    let secs = rest.split(':').fold(0u64, |acc, p| acc * 60 + p.parse::<u64>().unwrap_or(0));
    days * 86400 + secs
}

/// Parse `ps -axo pid=,ppid=,rss=,etime=,command=`.
fn parse_ps(out: &str) -> Vec<(i32, i32, u64, u64, String)> {
    out.lines().filter_map(|l| {
        let mut it = l.split_whitespace();
        let pid = it.next()?.parse().ok()?;
        let ppid = it.next()?.parse().ok()?;
        let rss: u64 = it.next()?.parse().ok()?;
        let et = etime(it.next()?);
        let cmd: String = it.collect::<Vec<_>>().join(" ").chars().take(300).collect();
        Some((pid, ppid, rss / 1024, et, cmd))
    }).collect()
}

/// Every process under each terminal's shell, depth first, the shell itself at depth 0.
fn trees(table: &[(i32, i32, u64, u64, String)], shells: &[(u32, i32)]) -> Vec<Proc> {
    let mut kids: HashMap<i32, Vec<usize>> = HashMap::new();
    let mut by_pid: HashMap<i32, usize> = HashMap::new();
    for (i, r) in table.iter().enumerate() { kids.entry(r.1).or_default().push(i); by_pid.insert(r.0, i); }
    let mut out = vec![];
    for &(pty, shell) in shells {
        let Some(&root) = by_pid.get(&shell) else { continue };
        let mut stack = vec![(root, 0u32)];
        let mut seen = HashSet::new();
        while let Some((i, depth)) = stack.pop() {
            if !seen.insert(i) || depth > 12 { continue; }
            let (pid, _, mb, secs, ref command) = table[i];
            out.push(Proc { pty, pid, depth, mb, secs, command: command.clone() });
            if let Some(c) = kids.get(&pid) { for &k in c.iter().rev() { stack.push((k, depth + 1)); } }
        }
    }
    out
}

fn ps_table() -> Vec<(i32, i32, u64, u64, String)> {
    Command::new("/bin/ps").args(["-axo", "pid=,ppid=,rss=,etime=,command="]).output()
        .map(|o| parse_ps(&String::from_utf8_lossy(&o.stdout))).unwrap_or_default()
}

fn sysctl(name: &str) -> String {
    Command::new("/usr/sbin/sysctl").args(["-n", name]).output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

/// "total = 2048.00M  used = 1024.50M  free = ..." → MB used.
fn swap_used(s: &str) -> u64 {
    s.split("used = ").nth(1).and_then(|r| r.split_whitespace().next())
        .and_then(|v| { let (n, unit) = v.split_at(v.len().saturating_sub(1)); n.parse::<f64>().ok().map(|n| if unit == "G" { n * 1024.0 } else { n }) })
        .map_or(0, |n| n.round() as u64)
}

fn free_pct() -> i32 {
    let out = Command::new("/usr/bin/memory_pressure").arg("-Q").output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    out.split("free percentage:").nth(1).and_then(|r| r.trim().trim_end_matches('%').split('%').next()?.trim().parse().ok()).unwrap_or(-1)
}

#[tauri::command]
pub async fn processes(state: State<'_, Ptys>) -> Result<Procs, String> {
    let shells = state.shells();
    tauri::async_runtime::spawn_blocking(move || Procs {
        rows: trees(&ps_table(), &shells),
        free_pct: free_pct(),
        swap_mb: swap_used(&sysctl("vm.swapusage")),
        total_mb: sysctl("hw.memsize").parse::<u64>().unwrap_or(0) / 1024 / 1024,
    }).await.map_err(|e| e.to_string())
}

/// Stop a process started inside one of Fawn's terminals (never the shell itself, never
/// anything else on the Mac).
#[tauri::command]
pub fn process_stop(state: State<'_, Ptys>, pid: i32, force: bool) -> Result<(), String> {
    let shells = state.shells();
    let ok = trees(&ps_table(), &shells).iter().any(|p| p.pid == pid && p.depth > 0);
    if !ok || pid <= 1 { return Err("That process is not running in a Fawn terminal any more.".into()); }
    let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
    if unsafe { libc::kill(pid, sig) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error().to_string()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ps_and_builds_each_terminals_tree() {
        let ps = "  100     1  2048     1-02:03:04 -zsh\n  200   100 409600  10:00 claude --continue\n  300   200 102400  00:05 node /x/server.js --port 3000\n  400     1  1024  01:00 Safari\n";
        let t = parse_ps(ps);
        assert_eq!(t[0], (100, 1, 2, 93784, "-zsh".into()));
        let rows = trees(&t, &[(7, 100)]);
        assert_eq!(rows.iter().map(|r| (r.pid, r.depth)).collect::<Vec<_>>(), [(100, 0), (200, 1), (300, 2)]);
        assert_eq!(rows[1].mb, 400);
        assert!(trees(&t, &[(7, 999)]).is_empty());
    }

    #[test]
    fn reads_swap_and_ages() {
        assert_eq!(swap_used("total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)"), 1025);
        assert_eq!(swap_used("total = 4.00G  used = 1.50G  free = 2.50G"), 1536);
        assert_eq!(etime("03:04"), 184);
    }
}
