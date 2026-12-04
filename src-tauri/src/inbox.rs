//! Files that programs in Fawn's terminals `open` show up in Fawn's preview.
//!
//! Agents like to finish with `open notes.md`, which hands the file to whatever app owns the
//! type (often VS Code) and pulls you out of Fawn. Fawn puts a tiny `open` first in its
//! terminals' PATH: plain existing files are written to an inbox that Fawn reads and previews;
//! the same when they are sent to a text editor (`open -e`, `open -a TextEdit`, VS Code...);
//! anything else (other apps and flags, folders, URLs, web pages) goes to the real /usr/bin/open.
//! The inbox only ever makes Fawn *show* a file, read-only, so nothing in it can run.
use std::path::{Path, PathBuf};

const SHIM: &str = r#"#!/bin/sh
# Fawn: files opened from a Fawn terminal are shown in Fawn's preview, also when they are
# sent to a text editor (open -e, -t, or -a/-b with an editor). Any other app, flag, folder,
# URL or web page goes to the system's open, unchanged.
[ -n "$FAWN_INBOX" ] && [ $# -ge 1 ] || exec /usr/bin/open "$@"
editor() {
  case "$(/usr/bin/basename "$1" .app | /usr/bin/tr '[:upper:]' '[:lower:]')" in
    textedit|"visual studio code"|code|cursor|windsurf|"sublime text"|bbedit|coteditor|zed|nova|com.apple.textedit|com.microsoft.vscode|com.sublimetext.4|com.barebones.bbedit) return 0 ;;
  esac
  return 1
}
files=0
want=
for a in "$@"; do
  if [ -n "$want" ]; then want=; editor "$a" && continue; exec /usr/bin/open "$@"; fi
  case "$a" in
    -a|-b) want=1; continue ;;
    -e|-t) continue ;;
    -*|*.html|*.htm|*.app|*.app/) exec /usr/bin/open "$@" ;;
  esac
  [ -f "$a" ] || exec /usr/bin/open "$@"
  case "$a" in *"
"*) exec /usr/bin/open "$@" ;; esac # a name with a line break would read as two paths
  files=$((files + 1))
done
[ -z "$want" ] && [ "$files" -ge 1 ] || exec /usr/bin/open "$@" # e.g. "open -a TextEdit" alone
skip=
for a in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case "$a" in -a|-b) skip=1; continue ;; -e|-t) continue ;; esac
  case "$a" in /*) p="$a" ;; *) p="$PWD/$a" ;; esac
  printf '%s\n' "$p" 2>/dev/null >> "$FAWN_INBOX" || exec /usr/bin/open "$@" # e.g. a sandbox
done
"#;

/// Write the `open` shim (if changed) and return (folder for PATH, inbox file).
pub fn install(data_dir: &Path) -> std::io::Result<(PathBuf, PathBuf)> {
    use std::os::unix::fs::PermissionsExt;
    let bin = data_dir.join("bin");
    std::fs::create_dir_all(&bin)?;
    let shim = bin.join("open");
    if std::fs::read_to_string(&shim).ok().as_deref() != Some(SHIM) {
        std::fs::write(&shim, SHIM)?;
    }
    std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755))?;
    Ok((bin, data_dir.join("open-inbox")))
}

/// Files asked for since the last call: existing regular files only, at most 8.
#[tauri::command]
pub fn open_inbox_take(app: tauri::AppHandle) -> Vec<String> {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else { return vec![] };
    take(&dir.join("open-inbox"))
}

fn take(inbox: &Path) -> Vec<String> {
    if !inbox.exists() { return vec![]; }
    // Move it aside first so a write that races this read lands in a fresh inbox.
    let taken = inbox.with_extension("taken");
    if std::fs::rename(inbox, &taken).is_err() { return vec![]; }
    let mut buf = Vec::new();
    if let Ok(f) = std::fs::File::open(&taken) { use std::io::Read; let _ = f.take(64 * 1024).read_to_end(&mut buf); }
    let text = String::from_utf8_lossy(&buf).into_owned();
    let _ = std::fs::remove_file(&taken);
    let mut out: Vec<String> = vec![];
    for line in text.lines() {
        let p = Path::new(line);
        if !p.is_absolute() || !p.is_file() { continue; }
        let Ok(real) = p.canonicalize() else { continue };
        let s = real.to_string_lossy().into_owned();
        if !out.contains(&s) { out.push(s); }
        if out.len() >= 8 { break; }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inbox_yields_existing_files_once() {
        let dir = std::env::temp_dir().join(format!("fawn-inbox-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a b.md");
        std::fs::write(&f, "x").unwrap();
        let inbox = dir.join("open-inbox");
        std::fs::write(&inbox, format!("{0}\n{0}\nrelative.md\n/nope/missing.md\n{1}\n", f.display(), dir.display())).unwrap();
        let got = take(&inbox);
        assert_eq!(got, vec![f.canonicalize().unwrap().to_string_lossy().into_owned()]);
        assert!(take(&inbox).is_empty(), "read once");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn shim_sends_plain_files_to_the_inbox_and_the_rest_to_open() {
        let dir = std::env::temp_dir().join(format!("fawn-shim-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (bin, inbox) = install(&dir).unwrap();
        std::fs::write(dir.join("n.md"), "x").unwrap();
        let run = |args: &[&str]| std::process::Command::new(bin.join("open")).args(args).current_dir(&dir)
            .env("FAWN_INBOX", &inbox).status().unwrap();
        assert!(run(&["n.md"]).success());
        // $PWD may spell the temp folder through /private; the file is the same.
        let line = std::fs::read_to_string(&inbox).unwrap();
        assert_eq!(Path::new(line.trim_end()).canonicalize().unwrap(), dir.join("n.md").canonicalize().unwrap());
        assert!(line.ends_with("/n.md\n"));
        // Sent to a text editor: shown in Fawn too.
        std::fs::remove_file(&inbox).unwrap();
        for args in [&["-a", "TextEdit", "n.md"][..], &["-e", "n.md"], &["-a", "/Applications/Visual Studio Code.app", "n.md"], &["-b", "com.apple.TextEdit", "n.md"]] {
            assert!(run(args).success(), "{args:?}");
        }
        assert_eq!(std::fs::read_to_string(&inbox).unwrap().lines().count(), 4);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
