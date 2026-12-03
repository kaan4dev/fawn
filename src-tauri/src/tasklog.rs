//! A permanent record of finished queue tasks: one JSON object per line in `tasks.jsonl`
//! in Fawn's data folder. Append-only, so a crash can at worst lose the last line.
//! `tasks.csv` next to it is rewritten after every task, newest first, with local times, so
//! the history opens as a table in Fawn, the data panel (SQL) or Excel.
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct TaskEntry {
    pub root: String,
    pub project: String,
    pub agent: String,
    pub text: String,
    /// Milliseconds since the epoch.
    pub added: u64,
    #[serde(default)]
    pub sent: Option<u64>,
    pub finished: u64,
    /// The agent's final message for the task.
    #[serde(default)]
    pub result: String,
    /// The question it ended on, if it asked one.
    #[serde(default)]
    pub asked: String,
}

fn file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("tasks.jsonl"))
}

fn append(path: &Path, e: &TaskEntry) -> Result<(), String> {
    if e.text.len() > 50_000 || e.result.len() > 20_000 || e.asked.len() > 2_000 || e.root.len() > 4096 || e.project.len() > 400 || e.agent.len() > 40 {
        return Err("Task is too large to record.".into());
    }
    let line = serde_json::to_string(e).map_err(|e| e.to_string())?;
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

/// Newest first, at most `limit`, only the given project (all projects when `root` is empty).
fn list(path: &Path, root: &str, limit: usize) -> Vec<TaskEntry> {
    let Ok(f) = std::fs::File::open(path) else { return vec![] };
    let mut out: Vec<TaskEntry> = std::io::BufReader::new(f)
        .lines()
        .map_while(Result::ok)
        .filter_map(|l| serde_json::from_str::<TaskEntry>(&l).ok())
        .filter(|e| root.is_empty() || e.root == root)
        .collect();
    out.reverse();
    out.truncate(limit);
    out
}

/// "2026-12-02 16:24" in the Mac's time zone.
fn local(ms: u64) -> String {
    let secs = (ms / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::localtime_r(&secs, &mut tm) }.is_null() { return String::new(); }
    format!("{:04}-{:02}-{:02} {:02}:{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min)
}

fn csv_cell(v: &str) -> String {
    // Excel and Numbers run cells that start like a formula: keep them text.
    let guarded;
    let v = if v.starts_with(['=', '+', '-', '@', '\t', '\r']) { guarded = format!("'{v}"); guarded.as_str() } else { v };
    if v.contains([',', '"', '\n', '\r']) || v.starts_with(' ') || v.ends_with(' ') { format!("\"{}\"", v.replace('"', "\"\"")) } else { v.to_string() }
}

fn write_csv(jsonl: &Path) -> Result<PathBuf, String> {
    let out = jsonl.with_extension("csv");
    let mut csv = String::from("\u{feff}Finished,Project,Agent,Task,Result,Asked,Added,Sent,Minutes,Folder\n");
    for e in list(jsonl, "", usize::MAX) {
        let opt = |t: u64| if t == 0 { String::new() } else { local(t) };
        let minutes = e.sent.filter(|&s| s > 0 && e.finished >= s).map(|s| ((e.finished - s) as f64 / 60000.0).round().max(1.0).to_string()).unwrap_or_default();
        let agent = match e.agent.as_str() { "claude" => "Claude", "codex" => "Codex", _ => "Terminal" };
        let row = [local(e.finished), e.project, agent.into(), e.text, e.result, e.asked, opt(e.added), opt(e.sent.unwrap_or(0)), minutes, e.root];
        csv += &row.iter().map(|c| csv_cell(c)).collect::<Vec<_>>().join(",");
        csv.push('\n');
    }
    let tmp = out.with_extension("csv.tmp");
    std::fs::write(&tmp, csv).and_then(|_| std::fs::rename(&tmp, &out)).map_err(|e| e.to_string())?;
    Ok(out)
}

#[tauri::command]
pub fn task_log_add(app: tauri::AppHandle, entry: TaskEntry) -> Result<(), String> {
    let f = file(&app)?;
    append(&f, &entry)?;
    write_csv(&f).map(|_| ())
}

/// The history as a table (rewritten now), for opening in the preview.
#[tauri::command]
pub fn task_log_table(app: tauri::AppHandle) -> Result<String, String> {
    Ok(write_csv(&file(&app)?)?.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn task_log_list(app: tauri::AppHandle, root: String, limit: usize) -> Result<Vec<TaskEntry>, String> {
    Ok(list(&file(&app)?, &root, limit.min(1000)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_survive_and_come_back_newest_first_per_project() {
        let dir = std::env::temp_dir().join(format!("fawn-tasklog-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("tasks.jsonl");
        let _ = std::fs::remove_file(&p);
        let e = |root: &str, text: &str, t: u64| TaskEntry { root: root.into(), project: "p".into(), agent: "claude".into(), text: text.into(), added: t, sent: Some(t + 1), finished: t + 2, result: String::new(), asked: String::new() };
        append(&p, &e("/a", "first\nline two", 1)).unwrap();
        append(&p, &e("/b", "other", 2)).unwrap();
        append(&p, &e("/a", "second", 3)).unwrap();
        std::fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"{broken\n").unwrap();
        let got = list(&p, "/a", 10);
        assert_eq!(got.iter().map(|x| x.text.as_str()).collect::<Vec<_>>(), ["second", "first\nline two"]);
        assert_eq!(list(&p, "", 10).len(), 3);
        assert_eq!(list(&p, "/a", 1).len(), 1);
        assert!(append(&p, &e("/a", &"x".repeat(60_000), 4)).is_err());
        let csv = std::fs::read_to_string(write_csv(&p).unwrap()).unwrap();
        let lines: Vec<&str> = csv.lines().collect();
        assert!(lines[0].starts_with("\u{feff}Finished,Project,Agent,Task,Result"));
        assert!(lines[1].contains(",second,") && lines[1].contains(",/a"));
        assert!(csv.contains("\"first\nline two\""));
        assert_eq!(csv_cell("=HYPERLINK(\"http://x\")"), "\"'=HYPERLINK(\"\"http://x\"\")\"");
        assert_eq!(csv_cell("-1+2"), "'-1+2");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
