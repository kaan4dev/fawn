//! The slash commands Claude knows in a project, for the chat's `/` completion: the project's and
//! your own commands (.claude/commands/**/*.md) and skills (.claude/skills/*/SKILL.md), with the
//! description from their front matter. Read only; nothing runs.
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Debug, PartialEq)]
pub struct SlashCommand {
    pub name: String,
    pub description: String,
    /// "project", "user" or "skill".
    pub source: &'static str,
}

/// `description:` from a Markdown file's front matter, or its first text line.
pub fn description_of(text: &str) -> String {
    let mut lines = text.lines();
    if text.starts_with("---") {
        lines.next();
        for l in lines.by_ref() {
            if l.trim() == "---" { break; }
            if let Some(d) = l.strip_prefix("description:") {
                return d.trim().trim_matches(|c| c == '"' || c == '\'').chars().take(140).collect();
            }
        }
    }
    lines.map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#')).unwrap_or("").chars().take(140).collect()
}

fn walk_md(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>, depth: u8) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && depth < 3 { walk_md(&p, base, out, depth + 1); continue; }
        if p.extension().is_some_and(|x| x == "md") {
            let rel = p.strip_prefix(base).unwrap_or(&p).with_extension("");
            let name = rel.to_string_lossy().replace('/', ":");
            out.push((name, p));
        }
    }
}

fn read_small(p: &Path) -> String {
    use std::io::Read;
    let mut s = String::new();
    if let Ok(f) = std::fs::File::open(p) { let _ = f.take(8192).read_to_string(&mut s); }
    s
}

pub fn commands_in(root: &Path, home: &Path) -> Vec<SlashCommand> {
    let mut out = Vec::new();
    for (dir, source) in [(root.join(".claude/commands"), "project"), (home.join(".claude/commands"), "user")] {
        let mut found = Vec::new();
        walk_md(&dir, &dir, &mut found, 0);
        for (name, p) in found {
            if out.iter().any(|c: &SlashCommand| c.name == name) { continue; }
            out.push(SlashCommand { name, description: description_of(&read_small(&p)), source });
        }
    }
    for dir in [root.join(".claude/skills"), home.join(".claude/skills")] {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let skill = e.path().join("SKILL.md");
            if !skill.is_file() { continue; }
            let name = e.file_name().to_string_lossy().into_owned();
            if out.iter().any(|c| c.name == name) { continue; }
            out.push(SlashCommand { name, description: description_of(&read_small(&skill)), source: "skill" });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out.truncate(300);
    out
}

#[tauri::command]
pub async fn claude_commands(root: String) -> Vec<SlashCommand> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(home) = dirs::home_dir() else { return vec![] };
        commands_in(Path::new(&root), &home)
    }).await.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finds_commands_and_skills() {
        let d = std::env::temp_dir().join(format!("fawn-cmds-{}", std::process::id()));
        let home = d.join("home");
        std::fs::create_dir_all(d.join(".claude/commands/ops")).unwrap();
        std::fs::create_dir_all(home.join(".claude/skills/cleaning")).unwrap();
        std::fs::write(d.join(".claude/commands/park.md"), "---\ndescription: Save where we are\n---\nbody").unwrap();
        std::fs::write(d.join(".claude/commands/ops/deploy.md"), "# Deploy\nShip it to TEST").unwrap();
        std::fs::write(home.join(".claude/skills/cleaning/SKILL.md"), "---\nname: cleaning\ndescription: \"Mac cleanup\"\n---\n").unwrap();
        let c = commands_in(&d, &home);
        assert_eq!(c.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(), ["cleaning", "ops:deploy", "park"]);
        assert_eq!(c[2].description, "Save where we are");
        assert_eq!(c[1].description, "Ship it to TEST");
        assert_eq!(c[0].source, "skill");
        std::fs::remove_dir_all(&d).ok();
    }
}
