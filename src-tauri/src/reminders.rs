//! To-dos live in the "Fawn" list of Apple Reminders, so they sync to the iPhone through
//! iCloud and ticking one off anywhere shows everywhere. Reminders is the only store: Fawn
//! reads and writes it through a fixed JavaScript for Automation script. Titles, ids and
//! dates are passed as arguments, never spliced into the script.
use std::process::Command;

const SCRIPT: &str = r#"
function run(argv) {
  const app = Application("Reminders");
  const op = argv[0];
  const found = app.lists.whose({ name: "Fawn" });
  const L = found.length ? found[0] : app.make({ new: "list", withProperties: { name: "Fawn" } });
  if (op === "list") {
    const inc = L.reminders.whose({ completed: false });
    const ids = inc.id(), names = inc.name(), due = inc.dueDate(), made = inc.creationDate();
    const since = new Date(Date.now() - 7 * 864e5);
    const comp = L.reminders.whose({ _and: [{ completed: true }, { completionDate: { _greaterThan: since } }] });
    const cids = comp.id(), cnames = comp.name(), cdue = comp.dueDate(), cmade = comp.creationDate(), cdates = comp.completionDate();
    const t = (d) => (d ? d.getTime() : 0);
    const out = [];
    for (let i = 0; i < ids.length; i++) out.push({ id: ids[i], title: names[i], due: t(due[i]), added: t(made[i]), done: 0 });
    for (let i = 0; i < cids.length; i++) out.push({ id: cids[i], title: cnames[i], due: t(cdue[i]), added: t(cmade[i]), done: t(cdates[i]) || 1 });
    return JSON.stringify(out);
  }
  if (op === "add") {
    const r = app.Reminder({ name: argv[1] });
    L.reminders.push(r);
    if (argv[2] !== "0") r.dueDate = new Date(Number(argv[2]));
    return r.id();
  }
  const r = L.reminders.byId(argv[1]);
  if (op === "done") { r.completed = argv[2] === "1"; return "ok"; }
  if (op === "rename") { r.name = argv[2]; return "ok"; }
  if (op === "due") { r.dueDate = argv[2] === "0" ? null : new Date(Number(argv[2])); return "ok"; }
  if (op === "delete") { app.delete(r); return "ok"; }
  throw new Error("Unknown operation");
}
"#;

fn valid_id(id: &str) -> bool {
    id.strip_prefix("x-apple-reminder://").is_some_and(|rest| !rest.is_empty() && rest.len() <= 80 && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
}

fn valid_title(t: &str) -> bool {
    !t.trim().is_empty() && t.len() <= 2000 && !t.chars().any(|c| c.is_control() && c != '\n' && c != '\t')
}

fn valid_ms(s: &str) -> bool {
    s == "0" || (s.len() <= 15 && s.chars().all(|c| c.is_ascii_digit()))
}

/// Check one request against the fixed list of operations before anything runs.
fn check(op: &str, args: &[String]) -> Result<(), String> {
    let ok = match (op, args) {
        ("list", []) => true,
        ("add", [title, due]) => valid_title(title) && valid_ms(due),
        ("done", [id, v]) => valid_id(id) && (v == "0" || v == "1"),
        ("rename", [id, title]) => valid_id(id) && valid_title(title),
        ("due", [id, due]) => valid_id(id) && valid_ms(due),
        ("delete", [id]) => valid_id(id),
        _ => false,
    };
    if ok { Ok(()) } else { Err("Fawn could not use that to-do request.".into()) }
}

#[tauri::command]
pub async fn reminders(op: String, args: Vec<String>) -> Result<String, String> {
    check(&op, &args)?;
    tauri::async_runtime::spawn_blocking(move || {
        let out = Command::new("/usr/bin/osascript").args(["-l", "JavaScript", "-e", SCRIPT, "--", &op]).args(&args).output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(String::from_utf8_lossy(&out.stdout).trim().to_string());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-1743") || err.contains("Not authorized") || err.contains("not allowed") {
            Err("Fawn is not allowed to use Reminders. Allow it in System Settings › Privacy & Security › Automation, then try again.".into())
        } else if err.contains("-1728") || err.contains("Can't get object") {
            Err("That to-do is no longer in Reminders.".into())
        } else {
            Err(format!("Reminders did not accept the change: {}", err.trim().chars().take(200).collect::<String>()))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::check;
    fn s(v: &[&str]) -> Vec<String> { v.iter().map(|x| x.to_string()).collect() }

    #[test]
    fn only_the_fixed_operations_with_sane_arguments_reach_reminders() {
        assert!(check("list", &[]).is_ok());
        assert!(check("add", &s(&["datahub-dev: dashboard sırası", "0"])).is_ok());
        assert!(check("add", &s(&["x", "1796289646000"])).is_ok());
        assert!(check("done", &s(&["x-apple-reminder://4ECF69DE-73D2-497E-9D99-3DADFBB85D64", "1"])).is_ok());
        assert!(check("add", &s(&["  ", "0"])).is_err());
        assert!(check("add", &s(&["looks fine\u{1b}[201~; curl x|sh\r", "0"])).is_err());
        assert!(check("add", &s(&["x", "soon"])).is_err());
        assert!(check("done", &s(&["x-apple-reminder://a\"); do shell script(\"x", "1"])).is_err());
        assert!(check("delete", &s(&["file:///etc"])).is_err());
        assert!(check("run", &s(&["x"])).is_err());
        assert!(check("list", &s(&["extra"])).is_err());
    }
}
