//! Chat view: Claude Code's own transcript of the session running in a terminal, read as it
//! grows and turned into small items for the webview (text, tool calls, results, diffs).
//! Nothing is sent anywhere; the chat view types into the same terminal the TUI runs in.
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct ChatSource {
    session: String,
    path: String,
}

#[derive(Serialize, Default)]
pub struct ChatChunk {
    items: Vec<Value>,
    /// Byte offset to read from next time.
    next: u64,
    /// The first read skipped the start of a long transcript.
    partial: bool,
    /// The file is shorter than the offset asked for (rewritten), or the conversation went back
    /// to an earlier message (rewind): read again from 0.
    reset: bool,
    /// The last line of the conversation read so far, to notice a rewind in the next read.
    last: Option<String>,
}

/// Claude Code keeps a folder per working directory, every non-alphanumeric character turned into '-'.
fn project_dir(home: &Path, cwd: &str) -> PathBuf {
    let key: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    home.join(".claude/projects").join(key)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The transcript of the Claude running as `pid` (Claude records its session per process in
/// ~/.claude/sessions/<pid>.json); without one, the newest transcript for `cwd`.
fn source(home: &Path, pid: Option<i32>, cwd: &str) -> Option<ChatSource> {
    if let Some(pid) = pid.filter(|p| *p > 0) {
        let meta = std::fs::read_to_string(home.join(format!(".claude/sessions/{pid}.json"))).ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        if let Some(m) = meta {
            let id = m.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let dir = m.get("cwd").and_then(Value::as_str).unwrap_or(cwd);
            if valid_id(id) {
                let p = project_dir(home, dir).join(format!("{id}.jsonl"));
                if p.is_file() {
                    return Some(ChatSource { session: id.into(), path: p.to_string_lossy().into_owned() });
                }
            }
        }
    }
    let rd = std::fs::read_dir(project_dir(home, cwd)).ok()?;
    let newest = rd.flatten().map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .max_by_key(|p| p.metadata().and_then(|m| m.modified()).ok())?;
    Some(ChatSource { session: newest.file_stem()?.to_string_lossy().into_owned(), path: newest.to_string_lossy().into_owned() })
}

/// The conversation the Claude running as `pid` is in, from Claude's own record of its process.
#[tauri::command]
pub fn claude_session_id(pid: i32) -> Option<String> {
    if pid <= 0 { return None; }
    let home = dirs::home_dir()?;
    let m: Value = serde_json::from_str(&std::fs::read_to_string(home.join(format!(".claude/sessions/{pid}.json"))).ok()?).ok()?;
    let id = m.get("sessionId")?.as_str()?;
    valid_id(id).then(|| id.to_string())
}

/// What the Claude running as `pid` says it is doing: "busy", "idle", "shell" (a shell command of
/// its own is running in the background)… None when it does not record it.
#[tauri::command]
pub fn claude_status(pid: i32) -> Option<String> {
    if pid <= 0 { return None; }
    let home = dirs::home_dir()?;
    let m: Value = serde_json::from_str(&std::fs::read_to_string(home.join(format!(".claude/sessions/{pid}.json"))).ok()?).ok()?;
    let s = m.get("status")?.as_str()?;
    (s.len() < 24 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')).then(|| s.to_string())
}

#[tauri::command]
pub async fn chat_source(pid: Option<i32>, cwd: String, agent: Option<String>) -> Option<ChatSource> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = dirs::home_dir()?;
        if agent.as_deref() == Some("codex") {
            // Codex: its newest session started in this folder.
            let p = crate::sessions::codex_files(&cwd, &home, 0).into_iter().next()?;
            return Some(ChatSource { session: p.file_stem()?.to_string_lossy().into_owned(), path: p.to_string_lossy().into_owned() });
        }
        source(&home, pid, &cwd)
    }).await.ok().flatten()
}

const FIRST_READ: u64 = 3 << 20;
const MAX_READ: u64 = 8 << 20;

/// Only Claude transcripts can be read this way.
fn allowed(home: &Path, path: &str) -> Option<PathBuf> {
    let real = Path::new(path).canonicalize().ok()?;
    let under = |d: &str| home.join(d).canonicalize().ok().is_some_and(|r| real.starts_with(r));
    ((under(".claude/projects") || under(".codex/sessions")) && real.extension().is_some_and(|x| x == "jsonl") && real.is_file()).then_some(real)
}

fn uuid_of(v: &Value) -> Option<&str> {
    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) { return None; }
    v.get("uuid").and_then(Value::as_str)
}

/// The lines of the conversation as it stands: from the newest line back along `parentUuid`.
/// A rewind leaves the old branch in the file; this drops it. A compaction starts a new chain
/// whose parent is gone; the walk then goes on from the line before it, so history stays.
fn active_chain(vals: &[Value]) -> std::collections::HashSet<String> {
    use std::collections::{HashMap, HashSet};
    let main: Vec<(usize, &str)> = vals.iter().enumerate().filter_map(|(i, v)| Some((i, uuid_of(v)?))).collect();
    let pos: HashMap<&str, usize> = main.iter().enumerate().map(|(k, (_, u))| (*u, k)).collect();
    let mut keep = HashSet::new();
    let Some(&(_, leaf)) = main.last() else { return keep };
    let mut cur = Some(leaf);
    while let Some(u) = cur {
        if !keep.insert(u.to_string()) { break; }
        let k = pos[u];
        let v = &vals[main[k].0];
        let parent = ["parentUuid", "logicalParentUuid"].iter().find_map(|f| v.get(*f).and_then(Value::as_str).filter(|p| pos.contains_key(p)));
        cur = match parent {
            Some(p) => Some(p),
            None if v.get("subtype").and_then(Value::as_str) == Some("compact_boundary") && k > 0 => Some(main[k - 1].1),
            None => None,
        };
    }
    keep
}

/// macOS's print panel for the window (its PDF menu saves the chat as a PDF). The page's print
/// styles show only the conversation.
#[tauri::command]
pub fn print_page(webview: tauri::Webview) -> Result<(), String> {
    webview.print().map_err(|e| e.to_string())
}

#[cfg(test)]
fn read_from(p: &Path, from: u64) -> Result<ChatChunk, String> {
    read_from_after(p, from, None)
}

fn read_from_after(p: &Path, from: u64, last: Option<String>) -> Result<ChatChunk, String> {
    let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if from > len {
        return Ok(ChatChunk { reset: true, ..Default::default() });
    }
    let (mut start, partial) = if from == 0 && len > FIRST_READ { (len - FIRST_READ, true) } else { (from, false) };
    let end = len.min(start + MAX_READ);
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; (end - start) as usize];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    if partial {
        // Begin at a whole line.
        let cut = buf.iter().position(|b| *b == b'\n').map_or(buf.len(), |i| i + 1);
        buf.drain(..cut);
        start += cut as u64;
    }
    // Only whole lines; a line still being written is read next time.
    let whole = buf.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    let vals: Vec<Value> = String::from_utf8_lossy(&buf[..whole]).lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    // Codex keeps a flat log (no parent links): every line in order.
    if p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("rollout-")) {
        let items = vals.iter().flat_map(simplify_codex).collect();
        return Ok(ChatChunk { items, next: start + whole as u64, partial, reset: false, last: None });
    }
    let next = start + whole as u64;
    let mut prev = last;
    let mut items = Vec::new();
    if start == 0 || partial {
        // A whole read: only the conversation as it stands now.
        let keep = active_chain(&vals);
        for v in &vals {
            match uuid_of(v) {
                Some(u) => { prev = Some(u.to_string()); if keep.contains(u) { items.extend(simplify(v)); } }
                // Without any ids (an older format) every line counts.
                None if keep.is_empty() => items.extend(simplify(v)),
                None => {}
            }
        }
    } else {
        for v in &vals {
            if let Some(u) = uuid_of(v) {
                // A line that does not follow the one before it: the conversation went back (rewind).
                let parent = v.get("parentUuid").and_then(Value::as_str);
                if let (Some(pa), Some(pr)) = (parent, prev.as_deref()) && pa != pr {
                    return Ok(ChatChunk { reset: true, ..Default::default() });
                }
                prev = Some(u.to_string());
            }
            items.extend(simplify(v));
        }
    }
    Ok(ChatChunk { items, next, partial, reset: false, last: prev })
}

#[tauri::command]
pub async fn chat_read(path: String, from: u64, last: Option<String>) -> Result<ChatChunk, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = dirs::home_dir().ok_or("No home folder.")?;
        let p = allowed(&home, &path).ok_or("Not a Claude transcript.")?;
        read_from_after(&p, from, last)
    }).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- transcript lines → items

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max { return s.to_string(); }
    let mut t: String = s.chars().take(max).collect();
    t.push('…');
    t
}

/// The tag Claude Code wraps a slash command in: "<command-name>/clear</command-name>".
fn tagged(s: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let a = s.find(&open)? + open.len();
    let b = s[a..].find(&format!("</{tag}>"))? + a;
    Some(s[a..b].trim().to_string())
}

/// Text of a tool result's content: a string, or text parts.
fn result_text(c: &Value) -> String {
    match c {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().filter_map(|x| x.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// A tool's input, kept small: the fields the chat shows, long ones shortened.
fn tool_input(name: &str, input: &Value) -> Value {
    let Some(o) = input.as_object() else { return json!({}) };
    let mut out = Map::new();
    for (k, v) in o {
        match (name, k.as_str()) {
            // File contents and replaced text come back in the result's patch.
            ("Write", "content") => { out.insert("lines".into(), json!(v.as_str().map_or(0, |s| s.lines().count()))); }
            ("Edit" | "MultiEdit", "old_string" | "new_string" | "edits") => {}
            ("TodoWrite", "todos") | ("AskUserQuestion", "questions") => { out.insert(k.clone(), v.clone()); }
            _ => match v {
                Value::String(s) => { out.insert(k.clone(), json!(cut(s, 1500))); }
                Value::Number(_) | Value::Bool(_) => { out.insert(k.clone(), v.clone()); }
                _ => {}
            },
        }
    }
    Value::Object(out)
}

/// What a tool result adds beyond its text: a diff for edits, the new file for writes.
fn result_extra(tur: &Value, item: &mut Map<String, Value>) {
    let Some(o) = tur.as_object() else { return };
    if let Some(Value::Array(hunks)) = o.get("structuredPatch") {
        let mut budget = 400usize;
        let hs: Vec<Value> = hunks.iter().filter_map(|h| {
            if budget == 0 { return None; }
            let lines: Vec<Value> = h.get("lines")?.as_array()?.iter().filter_map(Value::as_str)
                .take(budget).map(|l| json!(cut(l, 400))).collect();
            budget -= lines.len();
            Some(json!({ "old": h.get("oldStart"), "new": h.get("newStart"), "lines": lines }))
        }).collect();
        if !hs.is_empty() { item.insert("patch".into(), json!(hs)); }
    }
    let created = (o.get("type").and_then(Value::as_str) == Some("create")).then(|| o.get("content").and_then(Value::as_str)).flatten();
    if let Some(c) = created {
        item.insert("created".into(), json!(c.lines().take(80).map(|l| cut(l, 400)).collect::<Vec<_>>()));
        item.insert("total".into(), json!(c.lines().count()));
    }
    if let Some(f) = o.get("filePath").and_then(Value::as_str) { item.insert("file".into(), json!(f)); }
}

fn texts_of(content: Option<&Value>) -> String {
    content.and_then(Value::as_array).map(|a| a.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")).unwrap_or_default()
}

/// One line of a Codex session as chat items: messages, the commands it ran and their output, the end of a turn.
pub fn simplify_codex(v: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(pl) = v.get("payload") else { return out };
    match (v.get("type").and_then(Value::as_str), pl.get("type").and_then(Value::as_str)) {
        (Some("response_item"), Some("message")) => {
            let t = texts_of(pl.get("content"));
            match pl.get("role").and_then(Value::as_str) {
                Some("user") if !t.trim_start().starts_with('<') && !t.trim().is_empty() => out.push(json!({ "k": "user", "text": cut(&t, 20000), "images": 0 })),
                Some("assistant") if !t.trim().is_empty() => out.push(json!({ "k": "text", "text": cut(&t, 40000) })),
                _ => {}
            }
        }
        (Some("response_item"), Some("custom_tool_call" | "function_call")) => {
            let raw = pl.get("input").or_else(|| pl.get("arguments")).and_then(Value::as_str).unwrap_or("");
            // exec_command({"cmd": "..."}): show the command itself.
            let cmd = raw.find("\"cmd\":\"").map(|i| {
                let rest = &raw[i + 7..];
                let mut s = String::new(); let mut esc = false;
                for ch in rest.chars() { if esc { s.push(ch); esc = false; } else if ch == '\\' { esc = true; } else if ch == '"' { break; } else { s.push(ch); } }
                s
            }).unwrap_or_else(|| raw.lines().next().unwrap_or("").to_string());
            let name = pl.get("name").and_then(Value::as_str).unwrap_or("tool");
            if name != "wait" {
                out.push(json!({ "k": "tool", "id": pl.get("call_id"), "name": "Bash", "input": { "command": cut(&cmd, 1500) } }));
            }
        }
        (Some("response_item"), Some("custom_tool_call_output" | "function_call_output")) => {
            let t = match pl.get("output") { Some(Value::String(s)) => s.clone(), o => texts_of(o) };
            let t = t.split_once("Output:\n").map_or(t.as_str(), |(_, b)| b).to_string();
            let n = t.chars().count();
            let t = if n > 6000 { format!("…\n{}", t.chars().skip(n - 6000).collect::<String>()) } else { t };
            out.push(json!({ "k": "result", "id": pl.get("call_id"), "err": false, "text": t }));
        }
        (Some("event_msg"), Some("task_complete" | "turn_aborted")) => out.push(json!({ "k": "end", "ms": pl.get("duration_ms").cloned().unwrap_or(Value::Null) })),
        _ => {}
    }
    out
}

/// One transcript line as zero or more chat items.
pub fn simplify(v: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) { return out; }
    let ts = v.get("timestamp").cloned().unwrap_or(Value::Null);
    match v.get("type").and_then(Value::as_str) {
        Some("user") => {
            if v.get("isMeta").and_then(Value::as_bool) == Some(true) { return out; }
            let Some(content) = v.get("message").and_then(|m| m.get("content")) else { return out };
            let mut texts = Vec::new();
            let mut images = 0;
            let parts: Vec<Value> = match content { Value::Array(a) => a.clone(), other => vec![json!({ "type": "text", "text": other })] };
            for p in &parts {
                match p.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let t = p.get("text").and_then(Value::as_str).unwrap_or("");
                        if let Some(cmd) = tagged(t, "command-name") {
                            let args = tagged(t, "command-args").unwrap_or_default();
                            out.push(json!({ "k": "cmd", "text": format!("{cmd} {args}").trim(), "ts": ts }));
                        } else if !t.trim_start().starts_with('<') && !t.trim().is_empty() {
                            texts.push(t.to_string());
                        }
                    }
                    Some("image") => images += 1,
                    Some("tool_result") => {
                        let mut item = Map::new();
                        item.insert("k".into(), json!("result"));
                        item.insert("id".into(), p.get("tool_use_id").cloned().unwrap_or(Value::Null));
                        item.insert("err".into(), json!(p.get("is_error").and_then(Value::as_bool).unwrap_or(false)));
                        let mut text = result_text(p.get("content").unwrap_or(&Value::Null));
                        if let Some(tur) = v.get("toolUseResult") {
                            if let (Some(so), se) = (tur.get("stdout").and_then(Value::as_str), tur.get("stderr").and_then(Value::as_str).unwrap_or("")) {
                                text = if se.is_empty() { so.to_string() } else { format!("{so}\n{se}") };
                            }
                            result_extra(tur, &mut item);
                        }
                        // Long output: its end matters most (test summaries, errors).
                        let n = text.chars().count();
                        if n > 6000 { text = format!("…\n{}", text.chars().skip(n - 6000).collect::<String>()); }
                        item.insert("text".into(), json!(text));
                        out.push(Value::Object(item));
                    }
                    _ => {}
                }
            }
            if !texts.is_empty() || images > 0 {
                out.insert(0, json!({ "k": "user", "text": cut(&texts.join("\n"), 20000), "images": images, "ts": ts }));
            }
        }
        Some("assistant") => {
            // Which model answered: the chat shows it next to the message box.
            if let Some(m) = v.get("message").and_then(|m| m.get("model")).and_then(Value::as_str).filter(|m| m.starts_with("claude")) {
                out.push(json!({ "k": "model", "name": m }));
            }
            let Some(Value::Array(parts)) = v.get("message").and_then(|m| m.get("content")) else { return out };
            for p in parts {
                match p.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let t = p.get("text").and_then(Value::as_str).unwrap_or("");
                        if !t.trim().is_empty() { out.push(json!({ "k": "text", "text": cut(t, 40000) })); }
                    }
                    Some("tool_use") => {
                        let name = p.get("name").and_then(Value::as_str).unwrap_or("Tool");
                        out.push(json!({ "k": "tool", "id": p.get("id"), "name": name, "input": tool_input(name, p.get("input").unwrap_or(&Value::Null)) }));
                    }
                    _ => {}
                }
            }
        }
        // A message sent while Claude worked, which Claude took in during its turn.
        Some("attachment") => {
            let a = v.get("attachment");
            let queued = a.and_then(|a| a.get("type")).and_then(Value::as_str) == Some("queued_command")
                && a.and_then(|a| a.get("origin")).and_then(|o| o.get("kind")).and_then(Value::as_str).is_none_or(|k| k == "human");
            if let Some(t) = a.and_then(|a| a.get("prompt")).and_then(Value::as_str).filter(|_| queued) {
                out.push(json!({ "k": "user", "text": cut(t, 20000), "images": 0, "ts": ts, "mid": true }));
            }
        }
        // A message typed while Claude was busy: it waits in Claude's queue until the turn ends.
        Some("queue-operation") if v.get("operation").and_then(Value::as_str) == Some("enqueue") => {
            if let Some(t) = v.get("content").and_then(Value::as_str) { out.push(json!({ "k": "queued", "text": cut(t, 2000) })); }
        }
        Some("system") => match v.get("subtype").and_then(Value::as_str) {
            Some("turn_duration") => out.push(json!({ "k": "end", "ms": v.get("durationMs").cloned().unwrap_or(Value::Null) })),
            Some("compact_boundary") => out.push(json!({ "k": "compact" })),
            _ => {}
        },
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_text_and_commands() {
        let v = json!({ "type": "user", "message": { "content": "Fix the weekend rule" } });
        assert_eq!(simplify(&v)[0]["k"], "user");
        let c = json!({ "type": "user", "message": { "content": "<command-name>/clear</command-name><command-args></command-args>" } });
        assert_eq!(simplify(&c)[0]["text"], "/clear");
        let meta = json!({ "type": "user", "isMeta": true, "message": { "content": "x" } });
        assert!(simplify(&meta).is_empty());
        let reminder = json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "<system-reminder>x</system-reminder>" }] } });
        assert!(simplify(&reminder).is_empty());
    }

    #[test]
    fn tools_and_results() {
        let a = json!({ "type": "assistant", "message": { "content": [
            { "type": "text", "text": "Reading." },
            { "type": "tool_use", "id": "t1", "name": "Edit", "input": { "file_path": "/a.py", "old_string": "x", "new_string": "y" } },
        ] } });
        let items = simplify(&a);
        assert_eq!(items.len(), 2);
        assert_eq!(items[1]["input"]["file_path"], "/a.py");
        assert!(items[1]["input"].get("old_string").is_none());
        let m = json!({ "type": "assistant", "message": { "model": "claude-opus-5-5", "content": [{ "type": "text", "text": "hi" }] } });
        assert_eq!(simplify(&m)[0]["name"], "claude-opus-5-5");
        let r = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "ok" }] },
            "toolUseResult": { "filePath": "/a.py", "structuredPatch": [{ "oldStart": 3, "newStart": 3, "lines": ["-x", "+y"] }] } });
        let items = simplify(&r);
        assert_eq!(items[0]["k"], "result");
        assert_eq!(items[0]["patch"][0]["lines"][1], "+y");
        let b = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t2", "content": "" }] },
            "toolUseResult": { "stdout": "8 passed", "stderr": "" } });
        assert_eq!(simplify(&b)[0]["text"], "8 passed");
    }

    #[test]
    fn messages_taken_in_during_a_turn() {
        let a = json!({ "type": "attachment", "uuid": "u", "attachment": { "type": "queued_command", "prompt": "also check the logs", "origin": { "kind": "human" } } });
        let it = &simplify(&a)[0];
        assert_eq!(it["k"], "user");
        assert_eq!(it["text"], "also check the logs");
        let other = json!({ "type": "attachment", "attachment": { "type": "hook_success" } });
        assert!(simplify(&other).is_empty());
    }

    #[test]
    fn codex_lines() {
        let u = json!({ "type": "response_item", "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "fix the ETL" }] } });
        assert_eq!(simplify_codex(&u)[0]["k"], "user");
        let env = json!({ "type": "response_item", "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "<environment_context>x" }] } });
        assert!(simplify_codex(&env).is_empty());
        let c = json!({ "type": "response_item", "payload": { "type": "custom_tool_call", "call_id": "c1", "name": "exec", "input": "await tools.exec_command({\"cmd\":\"ls -la etl\"})" } });
        assert_eq!(simplify_codex(&c)[0]["input"]["command"], "ls -la etl");
        let o = json!({ "type": "response_item", "payload": { "type": "custom_tool_call_output", "call_id": "c1", "output": [{ "type": "input_text", "text": "Script completed\nOutput:\n" }, { "type": "input_text", "text": "a.py" }] } });
        assert!(simplify_codex(&o)[0]["text"].as_str().unwrap().contains("a.py"));
        let e = json!({ "type": "event_msg", "payload": { "type": "task_complete" } });
        assert_eq!(simplify_codex(&e)[0]["k"], "end");
    }

    #[test]
    fn queued_messages() {
        let q = json!({ "type": "queue-operation", "operation": "enqueue", "content": "next task" });
        assert_eq!(simplify(&q)[0]["k"], "queued");
        let r = json!({ "type": "queue-operation", "operation": "remove", "content": "next task" });
        assert!(simplify(&r).is_empty());
    }

    fn line(u: &str, p: Option<&str>, text: &str) -> String {
        json!({ "type": "user", "uuid": u, "parentUuid": p, "message": { "content": text } }).to_string() + "\n"
    }

    #[test]
    fn follows_the_conversation_after_a_rewind() {
        let dir = std::env::temp_dir().join(format!("fawn-chain-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.jsonl");
        // a → b → c, then a rewind to before c: d follows b.
        let first = line("a", None, "one") + &line("b", Some("a"), "two") + &line("c", Some("b"), "three");
        std::fs::write(&p, &first).unwrap();
        let c1 = read_from(&p, 0).unwrap();
        assert_eq!(c1.items.len(), 3);
        assert_eq!(c1.last.as_deref(), Some("c"));
        std::fs::write(&p, first.clone() + &line("d", Some("b"), "three, edited")).unwrap();
        let c2 = read_from_after(&p, c1.next, c1.last.clone()).unwrap();
        assert!(c2.reset, "a line that does not follow the last one means a rewind");
        let all = read_from(&p, 0).unwrap();
        let texts: Vec<&str> = all.items.iter().filter_map(|i| i["text"].as_str()).collect();
        assert_eq!(texts, ["one", "two", "three, edited"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn keeps_history_before_a_compaction() {
        let dir = std::env::temp_dir().join(format!("fawn-compact-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.jsonl");
        let compact = json!({ "type": "system", "subtype": "compact_boundary", "uuid": "x", "parentUuid": null, "logicalParentUuid": "gone" }).to_string() + "\n";
        std::fs::write(&p, line("a", None, "before") + &compact + &line("b", Some("x"), "after")).unwrap();
        let texts: Vec<String> = read_from(&p, 0).unwrap().items.iter().filter_map(|i| i["text"].as_str().map(String::from)).collect();
        assert_eq!(texts, ["before", "after"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_whole_lines_only() {
        let dir = std::env::temp_dir().join(format!("fawn-chat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.jsonl");
        std::fs::write(&p, "{\"type\":\"user\",\"message\":{\"content\":\"hi\"}}\n{\"type\":\"assis").unwrap();
        let c = read_from(&p, 0).unwrap();
        assert_eq!(c.items.len(), 1);
        assert_eq!(c.next, 43);
        assert!(read_from(&p, 10_000).unwrap().reset);
        std::fs::remove_dir_all(&dir).ok();
    }
}

