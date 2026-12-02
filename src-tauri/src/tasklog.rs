//! A permanent record of finished queue tasks: one JSON object per line in `tasks.jsonl`
//! in Fawn's data folder. Append-only, so a crash can at worst lose the last line.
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
}

fn file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("tasks.jsonl"))
}

fn append(path: &Path, e: &TaskEntry) -> Result<(), String> {
    if e.text.len() > 50_000 || e.root.len() > 4096 || e.project.len() > 400 || e.agent.len() > 40 {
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
    out.truncate(limit.min(1000));
    out
}

#[tauri::command]
pub fn task_log_add(app: tauri::AppHandle, entry: TaskEntry) -> Result<(), String> {
    append(&file(&app)?, &entry)
}

#[tauri::command]
pub fn task_log_list(app: tauri::AppHandle, root: String, limit: usize) -> Result<Vec<TaskEntry>, String> {
    Ok(list(&file(&app)?, &root, limit))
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
        let e = |root: &str, text: &str, t: u64| TaskEntry { root: root.into(), project: "p".into(), agent: "claude".into(), text: text.into(), added: t, sent: Some(t + 1), finished: t + 2 };
        append(&p, &e("/a", "first\nline two", 1)).unwrap();
        append(&p, &e("/b", "other", 2)).unwrap();
        append(&p, &e("/a", "second", 3)).unwrap();
        std::fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"{broken\n").unwrap();
        let got = list(&p, "/a", 10);
        assert_eq!(got.iter().map(|x| x.text.as_str()).collect::<Vec<_>>(), ["second", "first\nline two"]);
        assert_eq!(list(&p, "", 10).len(), 3);
        assert_eq!(list(&p, "/a", 1).len(), 1);
        assert!(append(&p, &e("/a", &"x".repeat(60_000), 4)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
