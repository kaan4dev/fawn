# Changelog

## 0.2.0

- Excel and CSV: view, edit and save. Word: faithful view, and editing for text, headings, lists and tables. Originals are backed up before saving.
- Convert To on right-click: Markdown, Word, HTML, text, CSV, Excel, JSON and image formats.
- Smart copy: code that Claude or Codex wrapped at the screen edge pastes as written. ⌘⇧C copies exactly what is on screen.
- Find in terminal (⌘F), text size (⌘+ ⌘− ⌘0) and a Settings window (⌘,).
- ⌘-click URLs and `file:line` paths in the terminal. Local dev servers open in the preview.
- Web preview for local servers, and a list of the servers running in each project with a Stop button.
- Project notes (⌘⇧N), saved as you type.
- Past conversations: resume any earlier Claude or Codex conversation of a project.
- Faster launch: the preview loads on first use.
- New icon: a fawn.
- Security: strict Content Security Policy and a navigation guard; Word files can no longer run embedded HTML; PDFs are checked before showing; Markdown cannot add forms or styles; Fawn's background git checks ignore repository config that runs programs; saving uses an exclusive temporary file; web pages in the preview are sandboxed; URLs, shells and session ids are validated.

## 0.1.0

- Projects across the top, each with its own terminals, Claude and Codex, file tree and preview.
- Claude and Codex launchers with new, continue and choose session, skip-permission mode by default.
- Split view, ask both agents, ⌘P and ⌘O, saved commands, git markers and diffs, repository links.
- Notifications when an agent finishes, confirmation before quitting, self-updating releases.
