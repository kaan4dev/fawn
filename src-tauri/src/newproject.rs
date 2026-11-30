//! New project wizard: a folder laid out like an existing project (agent commands, skills,
//! hooks, settings) but without its content, data or secrets.
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewProject {
    parent: String,
    name: String,
    description: String,
    /// Existing project to copy the agent setup from; None for a plain start.
    template: Option<String>,
    areas: Vec<String>,
    git: bool,
    venv: bool,
}

/// Agent setup worth reusing. Secrets, data, history and archives are never copied.
const COPY: &[&str] = &[".claude/commands", ".claude/hooks", ".claude/settings.json", ".agents", ".codex", ".gitignore"];
const NEVER: &[&str] = &["credentials", ".env", "settings.local.json", "scheduled_tasks.lock", ".DS_Store"];

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if NEVER.iter().any(|n| name.contains(n)) { continue; }
            copy_tree(&e.path(), &to.join(&name))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 80 && !n.starts_with('.') && !n.contains('/') && !n.contains('\0') && n.trim() == n
}

/// The paragraph after a "**Label:**" line in the template's CLAUDE.md (User, Language…).
/// Ends at a blank line or at the next "**Label:**" line.
fn paragraph(md: &str, label: &str) -> Option<String> {
    let start = md.find(&format!("**{label}:**"))?;
    let mut lines = md[start..].lines();
    let mut out = vec![lines.next()?];
    for l in lines {
        if l.trim().is_empty() || l.trim_start().starts_with("**") { break; }
        out.push(l);
    }
    Some(out.join("\n").trim().to_string())
}

pub fn claude_md(name: &str, description: &str, agent: &str, template_md: Option<&str>, areas: &[String]) -> String {
    let mut s = format!(
        "# {name} — {agent} working file\n\nThis file is loaded automatically in every session. Its purpose: establish\ncontext in one screen and restate the working rules. **It stays small on\npurpose** — the detail lives in each module's own files, which are not\nauto-loaded.\n\n"
    );
    if let Some(user) = template_md.and_then(|m| paragraph(m, "User")) { s += &format!("{user}\n"); }
    s += &format!("**Project:** {}\n\n", if description.trim().is_empty() { "(describe the project in one line)" } else { description.trim() });
    if let Some(lang) = template_md.and_then(|m| paragraph(m, "Language")) { s += &format!("{lang}\n\n"); }
    if !areas.is_empty() {
        s += "## Modules\n\nEach module keeps its live status in `<module>/for-claude/CLAUDE.md` and its log in `<module>/history.md`.\n\n";
        for a in areas { s += &format!("- `{a}/`\n"); }
        s += "\n";
    }
    s += "## Secrets\n\nPasswords and keys are not stored in this repository. Fawn provides them as\nenvironment variables from the macOS Keychain; refer to them by name (for\nexample `$DB_PASSWORD`) and never print their values.\n";
    s
}

#[tauri::command]
pub async fn project_create(spec: NewProject) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !valid_name(&spec.name) { return Err("Use a folder name without slashes, not starting with a dot.".into()); }
        let parent = Path::new(&spec.parent);
        if !parent.is_dir() { return Err("The location does not exist.".into()); }
        let root: PathBuf = parent.join(&spec.name);
        if root.exists() { return Err(format!("{} already exists there.", spec.name)); }
        let areas: Vec<String> = spec.areas.iter().map(|a| a.trim().to_lowercase().replace(' ', "-")).filter(|a| valid_name(a)).collect();
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let done = (|| -> Result<(), String> {
            let template = spec.template.as_deref().map(Path::new).filter(|t| t.is_dir());
            let template_md = template.and_then(|t| std::fs::read_to_string(t.join("CLAUDE.md")).ok());
            if let Some(t) = template {
                for item in COPY {
                    let from = t.join(item);
                    if from.exists() {
                        let to = root.join(item);
                        if let Some(p) = to.parent() { std::fs::create_dir_all(p).map_err(|e| e.to_string())?; }
                        copy_tree(&from, &to).map_err(|e| format!("Copying {item}: {e}"))?;
                    }
                }
            }
            std::fs::write(root.join("CLAUDE.md"), claude_md(&spec.name, &spec.description, "Claude", template_md.as_deref(), &areas)).map_err(|e| e.to_string())?;
            std::fs::write(root.join("AGENTS.md"), claude_md(&spec.name, &spec.description, "Codex", template_md.as_deref(), &areas)).map_err(|e| e.to_string())?;
            std::fs::create_dir_all(root.join("archive")).map_err(|e| e.to_string())?;
            std::fs::write(root.join("archive/.gitkeep"), "").map_err(|e| e.to_string())?;
            for a in &areas {
                let dir = root.join(a);
                std::fs::create_dir_all(dir.join("for-claude")).map_err(|e| e.to_string())?;
                std::fs::create_dir_all(dir.join("archive")).map_err(|e| e.to_string())?;
                std::fs::write(dir.join("archive/.gitkeep"), "").map_err(|e| e.to_string())?;
                std::fs::write(dir.join("for-claude/CLAUDE.md"), format!("# CLAUDE.md — {a}\n\n> Live status of this folder. Update on every bit of progress.\n")).map_err(|e| e.to_string())?;
                std::fs::write(dir.join("history.md"), format!("# {a} — history\n\n")).map_err(|e| e.to_string())?;
            }
            if !root.join(".gitignore").exists() {
                std::fs::write(root.join(".gitignore"), ".DS_Store\n.env\ncredentials.md\n.venv/\n__pycache__/\n*.pyc\n").map_err(|e| e.to_string())?;
            }
            if spec.venv {
                let ok = Command::new("/usr/bin/python3").args(["-m", "venv", ".venv"]).current_dir(&root).status().map(|s| s.success()).unwrap_or(false);
                if !ok { return Err("The Python environment could not be created (is python3 installed?). Everything else is ready.".into()); }
            }
            if spec.git {
                let run = |args: &[&str]| Command::new("/usr/bin/git").arg("-C").arg(&root).args(args).output().map(|o| o.status.success()).unwrap_or(false);
                if !run(&["init", "-q"]) { return Err("git init failed. Everything else is ready.".into()); }
                run(&["add", "-A"]);
                run(&["commit", "-q", "-m", "Start project"]);
            }
            Ok(())
        })();
        match done {
            Ok(()) => Ok(root.to_string_lossy().into_owned()),
            // Partial failures (venv, git) keep the folder: say what is missing, the rest works.
            Err(e) if root.join("CLAUDE.md").exists() => Err(format!("{e}\n\nCreated: {}", root.display())),
            Err(e) => { let _ = std::fs::remove_dir_all(&root); Err(e) }
        }
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_the_user_and_language_paragraphs() {
        let tpl = "# Ford\n\nintro\n\n**User:** Kaan (Data)\n**Project:** Ford HR\n\n**Language:** talk Turkish;\nwrite English.\n\n## Rules\n";
        let md = claude_md("acme", "Acme HR analytics", "Claude", Some(tpl), &["etl".into()]);
        assert!(md.starts_with("# acme — Claude working file"));
        assert!(md.contains("**User:** Kaan (Data)"));
        assert!(md.contains("**Project:** Acme HR analytics"));
        assert!(!md.contains("Ford HR"), "the template's project line is not copied");
        assert!(md.contains("**Language:** talk Turkish;\nwrite English."));
        assert!(md.contains("- `etl/`"));
    }

    #[test]
    fn creates_layout_without_secrets() {
        let base = std::env::temp_dir().join(format!("fawn-np-{}", std::process::id()));
        let tpl = base.join("tpl");
        std::fs::create_dir_all(tpl.join(".claude/commands")).unwrap();
        std::fs::write(tpl.join(".claude/commands/park.md"), "park").unwrap();
        std::fs::write(tpl.join(".claude/settings.local.json"), "{}").unwrap();
        std::fs::write(tpl.join("credentials.md"), "PW=x").unwrap();
        std::fs::write(tpl.join(".env"), "PW=x").unwrap();
        std::fs::write(tpl.join("CLAUDE.md"), "**User:** Me\n\n").unwrap();
        let spec = NewProject { parent: base.to_string_lossy().into(), name: "new".into(), description: "d".into(),
            template: Some(tpl.to_string_lossy().into()), areas: vec!["Data Delivery".into()], git: false, venv: false };
        let root = tauri::async_runtime::block_on(project_create(spec)).unwrap();
        let r = Path::new(&root);
        assert!(r.join(".claude/commands/park.md").exists());
        assert!(!r.join(".claude/settings.local.json").exists());
        assert!(!r.join("credentials.md").exists() && !r.join(".env").exists());
        assert!(r.join("data-delivery/for-claude/CLAUDE.md").exists());
        assert!(r.join("data-delivery/history.md").exists());
        assert!(std::fs::read_to_string(r.join(".gitignore")).unwrap().contains("credentials.md"));
        std::fs::remove_dir_all(&base).unwrap();
    }
}
