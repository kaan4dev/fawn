use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
pub struct Session {
    agent: &'static str,
    id: String,
    title: String,
    /// Last write, milliseconds since the epoch.
    updated: u64,
}

fn mtime(p: &Path) -> u64 {
    p.metadata().and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn clean_title(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t.starts_with('<') {
        return None; // command wrappers, environment context, caveats
    }
    let one: String = t.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(if one.chars().count() > 90 { one.chars().take(89).collect::<String>() + "…" } else { one })
}

fn text_of(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => clean_title(s),
        Value::Array(parts) => parts.iter().find_map(|p| p.get("text").and_then(|t| t.as_str()).and_then(clean_title)),
        _ => None,
    }
}

/// Newest files first, at most `limit`.
fn newest(mut files: Vec<PathBuf>, limit: usize) -> Vec<PathBuf> {
    files.sort_by_cached_key(|p| std::cmp::Reverse(mtime(p)));
    files.truncate(limit);
    files
}

fn claude(root: &str, home: &Path) -> Vec<Session> {
    // Claude Code keeps a folder per working directory, every non-alphanumeric character turned into '-'.
    let key: String = root.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let dir = home.join(".claude/projects").join(key);
    let Ok(rd) = std::fs::read_dir(&dir) else { return vec![] };
    let files = rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect();
    newest(files, 40).into_iter().filter_map(|p| {
        let id = p.file_stem()?.to_string_lossy().into_owned();
        let title = BufReader::new(File::open(&p).ok()?).lines().take(400).flatten().find_map(|l| {
            let v: Value = serde_json::from_str(&l).ok()?;
            match v.get("type")?.as_str()? {
                "summary" => v.get("summary")?.as_str().and_then(clean_title),
                "user" => text_of(v.get("message")?.get("content")?),
                _ => None,
            }
        })?;
        Some(Session { agent: "claude", id, title, updated: mtime(&p) })
    }).collect()
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>, depth: u8) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && depth < 4 { walk(&p, out, depth + 1); }
        else if p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("rollout-")) { out.push(p); }
    }
}

fn codex(root: &str, home: &Path) -> Vec<Session> {
    let mut files = vec![];
    walk(&home.join(".codex/sessions"), &mut files, 0);
    newest(files, 400).into_iter().filter_map(|p| {
        let mut lines = BufReader::new(File::open(&p).ok()?).lines().take(200).flatten();
        let meta: Value = serde_json::from_str(&lines.next()?).ok()?;
        let payload = meta.get("payload")?;
        let cwd = payload.get("cwd")?.as_str()?;
        if cwd != root && !cwd.starts_with(&format!("{root}/")) { return None; }
        let id = payload.get("id")?.as_str()?.to_string();
        let title = lines.find_map(|l| {
            let v: Value = serde_json::from_str(&l).ok()?;
            let pl = v.get("payload")?;
            if pl.get("type")?.as_str()? != "message" || pl.get("role")?.as_str()? != "user" { return None; }
            text_of(pl.get("content")?)
        })?;
        Some(Session { agent: "codex", id, title, updated: mtime(&p) })
    }).take(40).collect()
}

/// Past Claude and Codex conversations started in this project, newest first.
#[tauri::command]
pub async fn agent_sessions(root: String) -> Vec<Session> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return vec![] };
        let mut all = claude(&root, &home);
        all.extend(codex(&root, &home));
        all.sort_by_key(|s| std::cmp::Reverse(s.updated));
        all
    })
    .await
    .unwrap_or_default()
}

// ---------------------------------------------------------------- task queue: is the turn over?

/// Whitespace-normalised start of a prompt, the part that is compared.
fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(60).collect()
}

/// The last `max` bytes of a file as whole lines.
fn tail_lines(p: &Path, max: u64) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = File::open(p) else { return vec![] };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(max);
    if f.seek(SeekFrom::Start(start)).is_err() { return vec![] }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() { return vec![] }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    if start > 0 && !lines.is_empty() { lines.remove(0); } // first line is cut
    lines
}

/// Where the turn that `prompt` started begins: its prompt line, newest first.
fn prompt_pos(lines: &[Value], prompt: &str, is_prompt: &impl Fn(&Value) -> Option<String>) -> Option<usize> {
    let want = norm(prompt);
    lines.iter().rposition(|v| is_prompt(v).is_some_and(|t| {
        let t = norm(&t);
        !want.is_empty() && (t.starts_with(&want) || want.starts_with(&t) && t.len() >= 20 || t.contains("[Pasted text"))
    }))
}

/// What a transcript says about the turn that started with `prompt`.
/// Lines are already parsed; `is_prompt` and `is_end` know the agent's format.
fn turn_in(lines: &[Value], prompt: &str, is_prompt: impl Fn(&Value) -> Option<String>, is_end: impl Fn(&Value) -> bool) -> Option<bool> {
    let at = prompt_pos(lines, prompt, &is_prompt)?;
    // Over when the agent says so, or when a newer prompt arrived (the turn was interrupted).
    Some(lines[at + 1..].iter().any(|v| is_end(v) || is_prompt(v).is_some()))
}

/// The agent's last message in a turn: the one after `prompt`, or the latest turn when
/// `prompt` is empty. Stops at the next prompt.
fn reply_in(lines: &[Value], prompt: &str, is_prompt: impl Fn(&Value) -> Option<String>, reply: impl Fn(&Value) -> Option<String>) -> Option<String> {
    let at = if prompt.trim().is_empty() { lines.iter().rposition(|v| is_prompt(v).is_some())? } else { prompt_pos(lines, prompt, &is_prompt)? };
    let end = lines[at + 1..].iter().position(|v| is_prompt(v).is_some()).map_or(lines.len(), |i| at + 1 + i);
    let text = lines[at + 1..end].iter().rev().find_map(|v| reply(v).filter(|t| !t.trim().is_empty()))?;
    Some(text.trim().chars().take(4000).collect())
}

fn claude_files(cwd: &str, home: &Path, since: u64) -> Vec<PathBuf> {
    let key: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let Ok(rd) = std::fs::read_dir(home.join(".claude/projects").join(key)) else { return vec![] };
    let files: Vec<PathBuf> = rd.flatten().map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl") && mtime(p) + 5000 >= since).collect();
    newest(files, 6)
}

fn claude_prompt(v: &Value) -> Option<String> {
    if v.get("type")?.as_str()? != "user" || v.get("isMeta").and_then(Value::as_bool) == Some(true) { return None; }
    let text = match v.get("message")?.get("content")? {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().find_map(|x| (x.get("type")?.as_str()? == "text").then(|| x.get("text")?.as_str().map(str::to_string)).flatten())?,
        _ => return None,
    };
    // Background-task reports and command output arrive as tagged "user" text, not prompts.
    (!text.trim_start().starts_with('<')).then_some(text)
}

fn claude_reply(v: &Value) -> Option<String> {
    if v.get("type")?.as_str()? != "assistant" { return None; }
    let parts: Vec<&str> = v.get("message")?.get("content")?.as_array()?.iter()
        .filter(|x| x.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|x| x.get("text").and_then(Value::as_str)).collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn parse(p: &Path) -> Vec<Value> { parse_tail(p, 4 << 20) }

fn parse_tail(p: &Path, max: u64) -> Vec<Value> {
    tail_lines(p, max).iter().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

fn claude_turn(cwd: &str, home: &Path, prompt: &str, since: u64) -> Option<bool> {
    claude_files(cwd, home, since).iter().find_map(|p| turn_in(&parse(p), prompt, claude_prompt, claude_end))
}

pub(crate) fn codex_files(cwd: &str, home: &Path, since: u64) -> Vec<PathBuf> {
    let mut files = vec![];
    walk(&home.join(".codex/sessions"), &mut files, 0);
    let recent: Vec<PathBuf> = files.into_iter().filter(|p| mtime(p) + 5000 >= since).collect();
    newest(recent, 6).into_iter().filter(|p| {
        let first = File::open(p).ok().and_then(|f| BufReader::new(f).lines().next()).and_then(Result::ok);
        first.and_then(|l| serde_json::from_str::<Value>(&l).ok())
            .is_some_and(|m| m.get("payload").and_then(|p| p.get("cwd")).and_then(Value::as_str) == Some(cwd))
    }).collect()
}

fn codex_kind(v: &Value) -> Option<&str> {
    v.get("payload")?.get("type")?.as_str()
}

fn codex_prompt(v: &Value) -> Option<String> {
    let pl = v.get("payload")?;
    let text = match pl.get("type")?.as_str()? {
        "user_message" => pl.get("message")?.as_str()?.to_string(),
        // Newer Codex records only the model input: a user message with input_text parts.
        "message" if pl.get("role")?.as_str()? == "user" => pl.get("content")?.as_array()?.iter()
            .find_map(|x| x.get("text").and_then(Value::as_str).map(str::to_string))?,
        _ => return None,
    };
    (!text.trim_start().starts_with('<')).then_some(text) // environment context, not a prompt
}

fn codex_reply(v: &Value) -> Option<String> {
    let pl = v.get("payload")?;
    match pl.get("type")?.as_str()? {
        "agent_message" => pl.get("message")?.as_str().map(str::to_string),
        "message" if pl.get("role")?.as_str()? == "assistant" => {
            let parts: Vec<&str> = pl.get("content")?.as_array()?.iter().filter_map(|x| x.get("text").and_then(Value::as_str)).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        _ => None,
    }
}

fn codex_end(v: &Value) -> bool {
    matches!(codex_kind(v), Some("task_complete" | "turn_aborted"))
}

fn codex_turn(cwd: &str, home: &Path, prompt: &str, since: u64) -> Option<bool> {
    codex_files(cwd, home, since).iter().find_map(|p| turn_in(&parse(p), prompt, codex_prompt, codex_end))
}

/// The agent's final message for the turn `prompt` started (or its latest turn when `prompt`
/// is empty), for the task history and for noticing a question; empty when unknown.
#[tauri::command]
pub async fn agent_reply(kind: String, cwd: String, prompt: String, since: u64) -> String {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return String::new() };
        let r = match kind.as_str() {
            "claude" => claude_files(&cwd, &home, since).iter().find_map(|p| reply_in(&parse(p), &prompt, claude_prompt, claude_reply)),
            "codex" => codex_files(&cwd, &home, since).iter().find_map(|p| reply_in(&parse(p), &prompt, codex_prompt, codex_reply)),
            _ => None,
        };
        r.unwrap_or_default()
    }).await.unwrap_or_default()
}

/// Idle when the last end-of-turn marker comes after the last sign of work.
fn idle_in(lines: &[Value], is_end: impl Fn(&Value) -> bool, is_work: impl Fn(&Value) -> bool) -> Option<bool> {
    let end = lines.iter().rposition(&is_end);
    let work = lines.iter().rposition(|v| is_work(v) && !is_end(v));
    match (end, work) {
        (None, None) => None,
        (Some(e), w) => Some(w.is_none_or(|w| e > w)),
        (None, Some(_)) => Some(false),
    }
}

fn claude_end(v: &Value) -> bool {
    v.get("type").and_then(Value::as_str) == Some("system")
        && matches!(v.get("subtype").and_then(Value::as_str), Some("turn_duration" | "stop_hook_summary"))
}

fn claude_idle(cwd: &str, home: &Path) -> Option<bool> {
    let p = claude_files(cwd, home, 0).into_iter().next()?;
    idle_in(&parse_tail(&p, 1 << 20), claude_end, |v| matches!(v.get("type").and_then(Value::as_str), Some("user" | "assistant")))
}

fn codex_idle(cwd: &str, home: &Path) -> Option<bool> {
    codex_files(cwd, home, 0).iter().find_map(|p| idle_in(&parse_tail(p, 1 << 20), codex_end,
        |v| v.get("type").and_then(Value::as_str) == Some("response_item") || matches!(codex_kind(v), Some("task_started" | "user_message"))))
}

/// For the task queue, before typing the next task: "idle" when the agent's newest transcript
/// for this folder ends with a finished turn (background jobs may still run), "busy" while a
/// turn is in progress, "unknown" without a transcript.
#[tauri::command]
pub async fn agent_idle(kind: String, cwd: String) -> &'static str {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return "unknown" };
        let r = match kind.as_str() {
            "claude" => claude_idle(&cwd, &home),
            "codex" => codex_idle(&cwd, &home),
            _ => None,
        };
        match r { Some(true) => "idle", Some(false) => "busy", None => "unknown" }
    }).await.unwrap_or("unknown")
}

/// For the task queue: "done" once the agent's own transcript records the end of the turn that
/// `prompt` started, "working" while it has not, "unknown" when no transcript mentions the prompt.
#[tauri::command]
pub async fn agent_turn(kind: String, cwd: String, prompt: String, since: u64) -> &'static str {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return "unknown" };
        let r = match kind.as_str() {
            "claude" => claude_turn(&cwd, &home, &prompt, since),
            "codex" => codex_turn(&cwd, &home, &prompt, since),
            _ => None,
        };
        match r { Some(true) => "done", Some(false) => "working", None => "unknown" }
    }).await.unwrap_or("unknown")
}

/// Session ids are passed to a shell, so only allow the characters real ids use.
#[tauri::command]
pub fn valid_session_id(id: String) -> bool {
    // Starts with a letter or digit, so an id can never be read as an option ("--…").
    id.len() <= 80 && id.starts_with(|c: char| c.is_ascii_alphanumeric()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
    use super::{idle_in, reply_in, turn_in, valid_session_id};
    use serde_json::{json, Value};

    fn claude_prompt(v: &Value) -> Option<String> {
        (v["type"] == "user").then(|| v["message"]["content"].as_str().map(str::to_string)).flatten()
    }
    fn claude_end(v: &Value) -> bool { v["type"] == "system" && v["subtype"] == "turn_duration" }

    #[test]
    fn a_turn_is_over_only_after_the_agent_says_so() {
        let p = "ford reposuna git, oradaki dashboardları incele";
        let start = vec![json!({"type":"user","message":{"content":"earlier"}}), json!({"type":"system","subtype":"turn_duration"}),
            json!({"type":"user","message":{"content":p}}), json!({"type":"assistant"})];
        assert_eq!(turn_in(&start, p, claude_prompt, claude_end), Some(false));
        let mut done = start.clone();
        done.push(json!({"type":"system","subtype":"turn_duration"}));
        assert_eq!(turn_in(&done, p, claude_prompt, claude_end), Some(true));
        // A newer prompt (the user interrupted and typed) also ends it.
        let mut next = start.clone();
        next.push(json!({"type":"user","message":{"content":"something else"}}));
        assert_eq!(turn_in(&next, p, claude_prompt, claude_end), Some(true));
        // Not sent yet: unknown, never "done" because an older turn ended.
        assert_eq!(turn_in(&start[..2], p, claude_prompt, claude_end), None);
    }

    #[test]
    fn idle_means_the_last_turn_ended_after_the_last_work() {
        let work = |v: &Value| v["type"] == "user" || v["type"] == "assistant";
        let mut l = vec![json!({"type":"user","message":{"content":"x"}}), json!({"type":"assistant"})];
        assert_eq!(idle_in(&l, claude_end, work), Some(false));
        l.push(json!({"type":"system","subtype":"turn_duration"}));
        l.push(json!({"type":"queue-operation"})); // bookkeeping after the end is not work
        assert_eq!(idle_in(&l, claude_end, work), Some(true));
        l.push(json!({"type":"assistant"})); // resumed, e.g. a background agent reported back
        assert_eq!(idle_in(&l, claude_end, work), Some(false));
        assert_eq!(idle_in(&[], claude_end, work), None);
    }

    #[test]
    fn the_reply_is_the_last_text_of_that_turn() {
        let reply = |v: &Value| (v["type"] == "assistant").then(|| v["text"].as_str().map(str::to_string)).flatten();
        let l = vec![json!({"type":"user","message":{"content":"first task please"}}), json!({"type":"assistant","text":"working"}),
            json!({"type":"assistant","text":"Done. Shall I also update the docs?"}), json!({"type":"system","subtype":"turn_duration"}),
            json!({"type":"user","message":{"content":"second"}}), json!({"type":"assistant","text":"ok"})];
        assert_eq!(reply_in(&l, "first task please", claude_prompt, reply).as_deref(), Some("Done. Shall I also update the docs?"));
        assert_eq!(reply_in(&l, "", claude_prompt, reply).as_deref(), Some("ok"));
        assert_eq!(reply_in(&l, "never sent", claude_prompt, reply), None);
    }

    #[test]
    fn session_ids_allow_only_the_shell_safe_agent_alphabet() {
        assert!(valid_session_id("abc-123_X".into()));
        assert!(!valid_session_id("".into()));
        assert!(!valid_session_id("abc; touch /tmp/pwned".into()));
        assert!(!valid_session_id("é".into()));
        assert!(!valid_session_id("--dangerously-skip-permissions".into()));
        assert!(!valid_session_id("x".repeat(81)));
    }
}
