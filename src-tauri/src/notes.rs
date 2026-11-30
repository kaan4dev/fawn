use std::process::Command;

/// Mirror a project's notes into Apple Notes, folder "Fawn", one note per project.
/// Title and body are passed as arguments, never spliced into the script, so note
/// content cannot change what the script does.
const SCRIPT: &str = r#"
on run argv
  set noteTitle to item 1 of argv
  set noteBody to item 2 of argv
  tell application "Notes"
    set acct to default account
    if not (exists folder "Fawn" of acct) then make new folder at acct with properties {name:"Fawn"}
    set f to folder "Fawn" of acct
    set found to (notes of f whose name is noteTitle)
    if (count of found) is 0 then
      make new note at f with properties {body:noteBody}
    else
      set body of item 1 of found to noteBody
    end if
  end tell
  return "ok"
end run
"#;

#[tauri::command]
pub async fn apple_notes_sync(title: String, html: String) -> Result<(), String> {
    if title.is_empty() || title.len() > 200 || html.len() > 2_000_000 {
        return Err("Note is empty or too large.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Apple Notes names a note after its first line, so the title leads the body.
        let body = format!("<h1>{}</h1>{}", escape(&title), html);
        let out = Command::new("/usr/bin/osascript").arg("-e").arg(SCRIPT).arg("--").arg(&title).arg(&body).output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-1743") || err.contains("Not authorized") {
            Err("Fawn is not allowed to use Notes. Allow it in System Settings › Privacy & Security › Automation.".into())
        } else {
            Err(format!("Apple Notes did not accept the note: {}", err.trim().chars().take(200).collect::<String>()))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}
