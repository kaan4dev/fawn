//! The data panel: SQL against SQLite files, CSV/Excel tables, ClickHouse and PostgreSQL.
//! Read-only unless the user turns that off. Passwords come from the project's Keychain secrets.
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::Instant;

const MAX_ROWS: usize = 10_000;
const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;

fn read_response_limited(response: impl Read) -> Result<String, String> {
    let mut bytes = Vec::new();
    response.take(MAX_RESPONSE_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("The query result is larger than 16 MB. Narrow the query and try again.".into());
    }
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

#[derive(Serialize, Default)]
pub struct Table {
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    truncated: bool,
    ms: u128,
}

/// One CSV table handed in by the panel (Excel sheets arrive already as CSV).
#[derive(Deserialize)]
pub struct CsvTable { name: String, path: Option<String>, csv: Option<String> }

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Source {
    Sqlite { path: String },
    Files { tables: Vec<CsvTable> },
    Clickhouse { url: String, user: String, database: Option<String>, secret: Option<String> },
    Postgres { host: String, port: Option<u16>, user: String, database: String, secret: Option<String>, tls: Option<bool> },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query { root: String, source: Source, sql: String, read_only: bool }

fn table_name(n: &str) -> String {
    let mut s: String = n.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' }).collect();
    if s.is_empty() || s.starts_with(|c: char| c.is_ascii_digit()) { s.insert(0, 't'); }
    s
}

/// Run SQL through macOS's sqlite3 with JSON output; the SQL goes in on stdin.
/// `-safe` comes after any setup (`-cmd` CSV imports), so the SQL itself can never run a shell
/// command, write files (`.shell`, `edit()`, `writefile()`, `.output`, `.import '|cmd'`) or
/// reopen the database writable with `.open`.
fn sqlite(db: &str, setup: &[String], sql: &str, read_only: bool) -> Result<Table, String> {
    let mut args: Vec<String> = vec!["-json".into(), "-bail".into()];
    if read_only && db != ":memory:" { args.push("-readonly".into()); }
    for c in setup { args.push("-cmd".into()); args.push(c.clone()); }
    args.push("-safe".into());
    args.push("--".into());
    args.push(db.into());
    let mut child = Command::new("/usr/bin/sqlite3").args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(|e| e.to_string())?;
    let script = format!("{}\n", sql.trim().trim_end_matches(';').to_string() + ";");
    child.stdin.take().ok_or("no stdin")?.write_all(script.as_bytes()).map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().replace("Parse error near", "Error near").chars().take(800).collect());
    }
    // sqlite3 prints one JSON array per statement; the last one is the answer.
    let text = String::from_utf8_lossy(&out.stdout);
    let last = text.rfind("\n[").map(|i| &text[i + 1..]).unwrap_or(&text);
    let rows: Vec<serde_json::Map<String, serde_json::Value>> = if last.trim().is_empty() { vec![] } else { serde_json::from_str(last.trim()).map_err(|e| e.to_string())? };
    Ok(from_objects(rows))
}

fn cell(v: &serde_json::Value) -> Option<String> {
    match v { serde_json::Value::Null => None, serde_json::Value::String(s) => Some(s.clone()), other => Some(other.to_string()) }
}

fn from_objects(rows: Vec<serde_json::Map<String, serde_json::Value>>) -> Table {
    let columns: Vec<String> = rows.first().map(|r| r.keys().cloned().collect()).unwrap_or_default();
    let truncated = rows.len() > MAX_ROWS;
    let rows = rows.into_iter().take(MAX_ROWS).map(|r| columns.iter().map(|c| r.get(c).and_then(cell)).collect()).collect();
    Table { columns, rows, truncated, ms: 0 }
}

fn password(root: &str, secret: &Option<String>) -> Result<String, String> {
    match secret {
        None => Ok(String::new()),
        Some(name) => crate::secrets::load(root, std::slice::from_ref(name)).into_iter().next().map(|(_, v)| v)
            .ok_or_else(|| format!("The secret {name} is not in this project's Keychain. Add it under Secrets.")),
    }
}

fn clickhouse(url: &str, user: &str, database: &Option<String>, pw: &str, sql: &str, read_only: bool) -> Result<Table, String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) { return Err("Use the HTTP address, like https://host:8443".into()); }
    let mut req = ureq::post(url).set("X-ClickHouse-User", user).set("X-ClickHouse-Key", pw)
        .query("default_format", "JSONCompact").query("max_result_rows", &(MAX_ROWS + 1).to_string()).query("result_overflow_mode", "break");
    if read_only { req = req.query("readonly", "1"); }
    if let Some(db) = database.as_deref().filter(|d| !d.is_empty()) { req = req.query("database", db); }
    let resp = req.timeout(std::time::Duration::from_secs(120)).send_string(sql.trim().trim_end_matches(';'));
    let body = match resp {
        Ok(r) => read_response_limited(r.into_reader())?,
        Err(ureq::Error::Status(_, r)) => return Err(read_response_limited(r.into_reader()).unwrap_or_default().trim().chars().take(800).collect()),
        Err(e) => return Err(e.to_string()),
    };
    if body.trim().is_empty() { return Ok(Table::default()); }
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|_| body.chars().take(400).collect::<String>())?;
    let columns: Vec<String> = v["meta"].as_array().map(|m| m.iter().filter_map(|c| c["name"].as_str().map(str::to_string)).collect()).unwrap_or_default();
    let data = v["data"].as_array().cloned().unwrap_or_default();
    let truncated = data.len() > MAX_ROWS;
    let rows = data.iter().take(MAX_ROWS).map(|r| r.as_array().map(|a| a.iter().map(cell).collect()).unwrap_or_default()).collect();
    Ok(Table { columns, rows, truncated, ms: 0 })
}

struct Pg<'a> { host: &'a str, port: u16, user: &'a str, database: &'a str, tls: bool }

/// Statements that could end or change a read-only transaction. Strings and comments are
/// stripped first, so a value like 'commit' in a WHERE clause does not count.
fn ends_read_only(sql: &str) -> bool {
    let mut plain = String::new();
    let mut chars = sql.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' | '"' => { for d in chars.by_ref() { if d == c { break; } } plain.push(' '); }
            '-' if chars.peek() == Some(&'-') => { for d in chars.by_ref() { if d == '\n' { break; } } plain.push(' '); }
            '/' if chars.peek() == Some(&'*') => { chars.next(); let mut last = ' '; for d in chars.by_ref() { if last == '*' && d == '/' { break; } last = d; } plain.push(' '); }
            '$' => { plain.push(' '); } // dollar quoting is rare in a data panel; treat as a break
            _ => plain.push(c.to_ascii_lowercase()),
        }
    }
    plain.split(';').any(|stmt| {
        let first = stmt.split_whitespace().next().unwrap_or("");
        matches!(first, "commit" | "rollback" | "end" | "abort" | "begin" | "start" | "set" | "reset" | "savepoint" | "release" | "prepare" | "discard" | "do" | "call" | "copy" | "lock")
    })
}

fn postgres(c: Pg, pw: &str, sql: &str, read_only: bool) -> Result<Table, String> {
    let mut cfg = postgres::Config::new();
    cfg.host(c.host).port(c.port).user(c.user).dbname(c.database).password(pw).connect_timeout(std::time::Duration::from_secs(15));
    let mut client = if c.tls {
        let connector = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
        cfg.connect(postgres_native_tls::MakeTlsConnector::new(connector)).map_err(|e| e.to_string())?
    } else {
        cfg.connect(postgres::NoTls).map_err(|e| e.to_string())?
    };
    // The query could end the read-only transaction itself ("COMMIT; DELETE ..."): refuse
    // transaction and session statements while read only.
    if read_only && ends_read_only(sql) {
        return Err("Read only: transaction and SET statements are not allowed. Untick Read only to run them.".into());
    }
    if read_only { client.batch_execute("BEGIN READ ONLY").map_err(|e| e.to_string())?; }
    let res = client.simple_query(sql);
    if read_only { let _ = client.batch_execute("ROLLBACK"); }
    let msgs = res.map_err(|e| e.as_db_error().map(|d| d.message().to_string()).unwrap_or_else(|| e.to_string()))?;
    let mut t = Table::default();
    for m in msgs {
        if let postgres::SimpleQueryMessage::Row(r) = m {
            if t.columns.is_empty() { t.columns = r.columns().iter().map(|c| c.name().to_string()).collect(); }
            if t.rows.len() >= MAX_ROWS { t.truncated = true; break; }
            t.rows.push((0..r.len()).map(|i| r.get(i).map(str::to_string)).collect());
        }
    }
    Ok(t)
}

#[tauri::command]
pub async fn data_query(q: Query) -> Result<Table, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let mut t = match &q.source {
            Source::Sqlite { path } => sqlite(path, &[], &q.sql, q.read_only)?,
            Source::Files { tables } => {
                let dir = std::env::temp_dir().join(format!("fawn-data-{}-{}", std::process::id(), start.elapsed().as_nanos()));
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let mut setup: Vec<String> = vec![];
                for (i, tb) in tables.iter().enumerate() {
                    let file = match (&tb.path, &tb.csv) {
                        (Some(p), _) => p.clone(),
                        (None, Some(csv)) => { let f = dir.join(format!("{i}.csv")); std::fs::write(&f, csv).map_err(|e| e.to_string())?; f.to_string_lossy().into_owned() }
                        _ => continue,
                    };
                    if file.contains('"') || file.contains('\n') { return Err("Unsupported file name.".into()); }
                    setup.push(format!(".import --csv \"{}\" {}", file, table_name(&tb.name)));
                }
                setup.push(".mode json".into());
                let res = sqlite(":memory:", &setup, &q.sql, false);
                let _ = std::fs::remove_dir_all(&dir);
                res?
            }
            Source::Clickhouse { url, user, database, secret } => clickhouse(url, user, database, &password(&q.root, secret)?, &q.sql, q.read_only)?,
            Source::Postgres { host, port, user, database, secret, tls } =>
                postgres(Pg { host, port: port.unwrap_or(5432), user, database, tls: tls.unwrap_or(true) }, &password(&q.root, secret)?, &q.sql, q.read_only)?,
        };
        t.ms = start.elapsed().as_millis();
        Ok(t)
    }).await.map_err(|e| e.to_string())?
}

/// Table names for files, as the panel will call them in SQL.
#[tauri::command]
pub fn data_table_name(name: String) -> String { table_name(&name) }

#[cfg(test)]
mod read_only_tests {
    #[test]
    fn statements_that_end_a_read_only_transaction_are_spotted() {
        assert!(super::ends_read_only("COMMIT; DELETE FROM t"));
        assert!(super::ends_read_only("select 1;\n  rollback"));
        assert!(super::ends_read_only("SET default_transaction_read_only = off"));
        assert!(!super::ends_read_only("select * from t where note = 'commit; set x'"));
        assert!(!super::ends_read_only("select 1 -- ; commit"));
        assert!(!super::ends_read_only("select \"end\" from t"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_reader_rejects_results_over_the_limit() {
        let oversized = vec![b'x'; (MAX_RESPONSE_BYTES + 1) as usize];
        assert!(read_response_limited(oversized.as_slice()).unwrap_err().contains("larger than 16 MB"));
    }

    #[test]
    fn response_reader_accepts_results_at_the_limit() {
        let exact = vec![b'x'; MAX_RESPONSE_BYTES as usize];
        assert_eq!(read_response_limited(exact.as_slice()).unwrap().len() as u64, MAX_RESPONSE_BYTES);
    }

    #[test]
    fn names() {
        assert_eq!(table_name("Employee History 2026"), "employee_history_2026");
        assert_eq!(table_name("2026-data"), "t2026_data");
    }

    #[test]
    fn queries_csv_files_and_joins_them() {
        let q = Query { root: "/tmp".into(), read_only: true, sql: "select p.name, c.city from people p join cities c on c.id = p.city_id order by p.name".into(),
            source: Source::Files { tables: vec![
                CsvTable { name: "people".into(), path: None, csv: Some("name,city_id\nAda,1\nCan,2\n".into()) },
                CsvTable { name: "cities".into(), path: None, csv: Some("id,city\n1,İzmir\n2,Ankara\n".into()) },
            ] } };
        let t = tauri::async_runtime::block_on(data_query(q)).unwrap();
        assert_eq!(t.columns, vec!["name", "city"]);
        assert_eq!(t.rows, vec![vec![Some("Ada".into()), Some("İzmir".into())], vec![Some("Can".into()), Some("Ankara".into())]]);
    }

    #[test]
    fn sqlite_read_only_refuses_writes_and_reports_errors() {
        let db = std::env::temp_dir().join(format!("fawn-test-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&db);
        sqlite(db.to_str().unwrap(), &[], "create table t(x int); insert into t values (1), (2)", false).unwrap();
        let t = sqlite(db.to_str().unwrap(), &[], "select sum(x) as s from t", true).unwrap();
        assert_eq!(t.rows, vec![vec![Some("3".into())]]);
        assert!(sqlite(db.to_str().unwrap(), &[], "delete from t", true).is_err());
        assert!(sqlite(db.to_str().unwrap(), &[], "selec nonsense", true).is_err());
        // The SQL can never run commands or write, read only or not.
        let marker = std::env::temp_dir().join(format!("fawn-pwned-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let m = marker.to_str().unwrap();
        for evil in [format!(".shell touch {m}"), format!("select edit('x', 'touch {m}')"), format!("select writefile('{m}', 'x')"), format!(".output {m}\nselect 1"), format!(".open {}\ninsert into t values (9)", db.to_str().unwrap())] {
            let _ = sqlite(db.to_str().unwrap(), &[], &evil, true);
            let _ = sqlite(":memory:", &[], &evil, false);
        }
        assert!(!marker.exists(), "no file written");
        assert_eq!(sqlite(db.to_str().unwrap(), &[], "select count(*) as n from t", true).unwrap().rows, vec![vec![Some("2".into())]]);
        let _ = std::fs::remove_file(&db);
    }
}
