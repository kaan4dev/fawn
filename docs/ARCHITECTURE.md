# Architecture

Fawn is a [Tauri 2](https://tauri.app) app: a small Rust process that owns the terminals and touches the system, and a WebKit view (macOS's own, no bundled browser) that draws everything. The UI is plain TypeScript and CSS, with no framework.

```
┌──────────────────────── WebKit view (src/) ────────────────────────┐
│ main.ts  wires everything: sidebar, project tabs, shortcuts, menus │
│ tabs.ts  projects + terminals model, xterm.js, split, agents       │
│ explorer.ts  file tree        preview.ts  code/Markdown/media/web  │
│ office.ts  Excel/Word         convert.ts  Convert To               │
│ palette.ts  ⌘P ⌘O ⌘⇧Enter     settings.ts  preferences             │
└───────────────┬────────────────────────────────────────────────────┘
                │ invoke() commands, Channel for terminal output
┌───────────────┴──────────── Rust (src-tauri/src/) ─────────────────┐
│ pty.rs  shells via portable-pty, cwd and foreground process        │
│ fs.rs   list/read/write files, notes, open, file search            │
│ git.rs  status, diff, remote web URL                               │
│ servers.rs  listening ports (lsof)   sessions.rs  past AI chats    │
│ convert.rs  sips / textutil          lib.rs  menu, plugins         │
│ secrets.rs  Keychain (database passwords)  search.rs  ⌘⇧F          │
│ attach.rs  clipboard, pasted images                                 │
│ newproject.rs  wizard  remote/  phone control server + phone page  │
│ data.rs  SQL (sqlite3, ClickHouse HTTP, PostgreSQL)  venv.rs  .venv │
└────────────────────────────────────────────────────────────────────┘
```

## Frontend modules

| File | Responsibility |
|---|---|
| `main.ts` | Entry point. Renders the project tabs and the sidebar, connects buttons, menus and keyboard shortcuts, notifications, quitting and updates. |
| `tabs.ts` | The model. `Workspace` (a project) and `Tab` (a terminal). Creates xterm.js terminals, streams PTY output, detects Claude/Codex, split view, MRU switching, "agent finished" detection, persistence. |
| `explorer.ts` | The file tree: lazy folder loading, expand state per project, git markers. |
| `preview.ts` | The right panel: code (CodeMirror, read-only), Markdown, images, PDF, media, git diffs, web pages, notes. Loaded on first use. |
| `office.ts` | Word view/edit and the entry point for spreadsheets. docx-preview, Mammoth and docx are imported only when such a file opens. |
| `grid.ts` | The spreadsheet editor: virtualised grid over an ExcelJS workbook, formulas via fast-formula-parser, formatting toolbar, undo, clipboard. |
| `gridlib.ts` | Pure spreadsheet helpers (references, number formats, theme colours). Unit tested. |
| `pathlib.ts` | Pure path detection for terminal output, including paths with spaces and line numbers. Unit tested. |
| `sessionpicker.ts` / `sessionlib.ts` | Conversation picker UI and pure timestamp labels. |
| `gridstyle.ts` | Workbook cell style to CSS conversion, tested separately from the virtualized grid. |
| `pdftools.ts` | PDF page tools on pdf-lib: rotate, delete, extract, merge. |
| `convert.ts` | Convert To: Markdown, CSV, Excel and JSON conversions in the browser; images and rich text go to `convert.rs`. |
| `panels.ts` | Project overview, git review, task queue, new project, prompt library and search everywhere, rendered into the preview. |
| `procs.ts` | Running processes panel; `procs.rs` lists each terminal's process tree with `ps` and only stops processes inside Fawn's terminals. |
| `reply.ts` | Reads an agent's final message (from `sessions.rs` `agent_reply`): the question it ends on, and its first sentence. `screenMenu` reads a permission or choice menu off the screen for the chat view. |
| `chat.ts` | Chat view of a Claude tab, loaded when first shown. Renders the transcript that `chat.rs` reads (`chat_source` finds the session from `~/.claude/sessions/<pid>.json`, `chat_read` reads new lines from a byte offset). Input goes to the same PTY: messages are pasted like the queue's, menu choices are key presses, Stop is Esc. Also: ⌘F with the CSS Highlight API, Quote, the context ring and Export (Markdown via `chat_read`, PDF via `print_page` and print styles). |
| `usage.rs` | Plan usage and context fill without tokens: Claude is started with `--settings` whose status line is a tiny script that saves its JSON input (`usage.json` for the plan windows, `ctx/<session>.json` per session). Skipped when you have your own status line. |
| `selftest.ts` | Developer builds only: started with `FAWN_SELFTEST=/tmp/<new folder>` (use a separate identifier, e.g. `npx tauri dev --config '{"identifier":"dev.kaan4.fawn.selftest"}'`), it drives the chat view against a real Claude (trust menu, delivery and reply times, quick messages, view switching, Claude not running) and writes `/tmp/fawn-selftest.json`. Not in release builds. |
| `complete.ts` | `/` and `@` completion in the chat's message box: commands from `commands.rs` (`claude_commands`) plus Claude's own, files from `list_files`. Unit tested. |
| `codeblock.ts` | Code blocks in chat replies: lezer highlighting with the preview's language parsers, and a Copy button. |
| `tableview.ts` | CSV/TSV and Excel (ExcelJS browser build) as read-only tables; Edit as Spreadsheet opens `grid.ts`. |
| `pdfview.ts` | PDF pages drawn with pdf.js (worker bundled, no eval, no wasm), drawn near the viewport and freed when far away. |
| `txtlook.ts` | Reading view for `.txt` in the editor: line decorations for titles, lists, quotes, rules and space-aligned lines. Unit tested. |
| `projecticons.ts` | Small original project marks (16px strokes) and the default mark from a project's name. |
| `promptlib.ts` | Pure helpers for prompts and note tasks. Unit tested. |
| `datapanel.ts` | The optional SQL panel, loaded only when opened. |
| `phonelib.ts` | Pure helpers for phone control (spotting an agent's permission question). Unit tested. |
| `palette.ts` | The floating box for ⌘P, ⌘O, ⌘⇧Enter and saving commands, plus fuzzy matching. |
| `copy.ts` | Smart copy: rejoins lines that terminal UIs hard-wrap and removes their margin. Pure and unit tested. |
| `sheet.ts` | CSV parsing and writing, column names. Pure and unit tested. |
| `settings.ts` | Preferences with defaults, clamping and change listeners. |
| `icons.ts` | The 16px stroke icon set. |

## Rust commands

All commands are registered in `lib.rs`. Long-running ones (`git_status`, `list_files`, `agent_sessions`, `listening_servers`, `convert_native`) run on a blocking thread so the UI never waits.

Terminal output goes through a Tauri `Channel<String>`. The reader thread decodes UTF-8 incrementally so multi-byte characters split across reads are not mangled.

## Where state lives

| What | Where |
|---|---|
| Projects, terminals, open folders, saved commands | `localStorage` key `fawn.state.v2` |
| Preferences | `localStorage` key `fawn.settings.v1` |
| Skip-permission choice per agent | `localStorage` keys `fawn.yolo.claude`, `fawn.yolo.codex` |
| Database passwords (data panel) | macOS Keychain, service `Fawn: <project folder>`; connections only keep the item name |
| Prompt library | `~/Library/Application Support/dev.kaan4.fawn/state/prompts.json` (Markdown text) |
| Plan usage and context fill | `~/Library/Application Support/dev.kaan4.fawn/usage/` (`statusline.sh`, `claude-settings.json`, `usage.json`, `ctx/`; context files older than 3 days are removed) |
| Finished queue tasks | `tasks.jsonl` and `tasks.csv` in the data folder (`tasklog.rs`) |
| Terminal scrollback for session restore | `~/Library/Application Support/dev.kaan4.fawn/state/scrollback.json` |
| Backups made before saving an edited file | `~/Library/Application Support/dev.kaan4.fawn/backups/` |

On launch, terminals reopen in their last folders. Claude and Codex terminals continue their last conversation.

## Agent detection

A terminal counts as Claude or Codex when its foreground process's executable path contains `claude` or `codex` (Claude's process name is its version number, so the name alone is not enough). A terminal opened from the Claude or Codex button keeps that identity after the agent exits.

"Finished" means: output for more than 4 seconds, then 3 seconds of silence.

## Security notes

The main webview is trusted app code with access to registered Tauri commands; Fawn is not an OS sandbox for project files. Previewed content is untrusted and must never inherit that access. So:

- Markdown, Word HTML and the chat view's messages go through DOMPurify. `chat_read` only reads `.jsonl` files under `~/.claude/projects`. Nothing else is inserted as HTML without escaping.
- Web pages in the preview run in a sandboxed iframe without `allow-same-origin`.
- The webview's CSP blocks scripts from inline content and external origins; only the explicit local preview frames are allowed.
- `open_url` accepts only http(s); `open_external` only existing local paths.
- Session ids and custom shells are validated before they reach a shell.
- Saving writes to a temporary file and renames it, after backing up the original.
- Database passwords are written to the Keychain once and read only by Rust when a query runs.
- The environment Fawn was started with is cleaned of other tools' session variables (Claude Code, VS Code, iTerm, tmux) before a shell starts.

ClickHouse responses are capped at 16 MiB and returned rows at 10,000. Keep limits on response bytes as well as row counts when adding remote data sources.

## Python environments

When a terminal starts in a project with a `.venv`, `pty.rs` points zsh at `venv.rs`'s small startup files (`ZDOTDIR`). They source the user's own `.zshenv`, `.zprofile`, `.zshrc` and `.zlogin` unchanged, then activate the environment and restore `ZDOTDIR`.

## Phone control

`remote/mod.rs` runs a small HTTP server of its own (`remote/http.rs`: connection, time and size limits, no keep-alive) on port 47110 of the Tailscale address when turned on. It serves `remote/phone.html` and relays authenticated `POST /api` requests to the webview as a `remote-request` event; `main.ts` answers with `remote_respond`. The allowed actions are fixed: `state`, `tail`, `send`, `key`, `command`, `agent`, `choose`, `queue`, `queue-add`, `queue-start`, `queue-pause` and `photo` (saved by Rust, then typed as a path).

## Releases and updates

`.github/workflows/release.yml` builds on a version tag, signs the updater archive with the key in the `TAURI_SIGNING_PRIVATE_KEY` secret and publishes the release with `latest.json`. The app checks `releases/latest/download/latest.json` and verifies the signature with the public key in `tauri.conf.json` before installing.
