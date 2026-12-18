# Changelog

## 0.20.0

A quieter sidebar and a chat that does more.
- Your plan usage at the foot of the sidebar: how much of this week (or the next 5 hours) is used and when it resets. It comes from Claude's own status line, so it costs no tokens. If you have your own status line, it is left alone and the bar does not show.
- Context ring next to the Send button: how full the conversation is. From 80% it suggests Compact; click twice to run /compact.
- Send becomes Stop (■) while Claude works and the box is empty.
- ⌘F finds in the conversation: matches are lit, Enter and Shift-Enter move between them.
- Select text in a reply and click Quote: it goes above your next message as a quote.
- Drop a file on the chat and it goes in as @path (relative inside the project); pictures go in as pictures.
- Long pastes become a small "Pasted text · 240 lines" chip you can open or remove, instead of filling the box.
- ⌘↑ and ⌘↓ jump between your messages.
- Export Chat as Markdown or PDF (⌘K). PDF uses the macOS print panel, in light print colours.
- The project's quick commands (/park…) are small buttons in the message box; right-click one for more. ⌥⌘1–9 and ⌘K still send them.
- The model moved to the foot of the sidebar, above the usage bar; click to switch. The Plan button is gone (Shift-Tab or ask Claude).
- Projects have small marks of their own: KOÇ, DATAHUB and FORD get one by default. Right-click a project, Icon, to pick another, use the first letter, or choose an image.
- The window buttons sit inside the sidebar; the row of small tool buttons is gone (New Terminal and the queue are in ⌘K).
- Reminders and Notes connections removed.
- Smoother: no blur behind the panels, and the chat checks less often while nothing happens.
- Phone: projects show their marks too.
- Codex in the chat view (lightly: messages and replies).

## 0.19.0

- Each project has its own light: the glow behind the window takes the project's colour and shifts softly when you switch. Right-click a project, Light Colour (or ⌘K, Project Light) to choose it; by default it comes from the name.
- The window's edge glows faint amber while an agent waits for you, and soft green for a moment when one finishes.
- Focus mode (⌘.): the sidebar and preview step aside, the conversation stays in the middle.
- Soft movement: a short fade when a project comes to the front, and new lines in the chat come in gently (none with Reduce Motion).
- Helvetica Neue for the interface and Claude's replies, Menlo for code.
- In the message box, / lists commands (the project's, yours, skills and Claude's own, with what they do) and @ finds a file of the project. ↑↓, Enter or Tab, Esc.
- Model and Plan next to the message box: see which model answers, switch between Opus, Sonnet and Haiku, and turn Plan mode on or off without typing a command.
- Code blocks in replies are coloured by language and have a Copy button that is always there.
- Pictures you send show as small thumbnails instead of a long path.
- Excel workbooks open as dark, readable tables with a tab per sheet and values as Excel formats them; Edit as Spreadsheet (in •••) opens the editor.
- The chat knows when Claude is working from Claude's own record, so "working" no longer shows while it is idle, and the status is no longer shown twice.
- Fixed: a message sent while Claude was just starting could carry the start command into the conversation.
- Phone: the new look too, with the project's light, coloured initials and the same amber for "waiting for you".
- Security: no known vulnerabilities in dependencies (serde_json updated; patched unzipper, glob and uuid pinned under exceljs).

## 0.18.0

A new look, Aurora: softer and less crowded.
- Soft teal and violet light behind the window; the sidebar, terminal and preview float as rounded sheets. The terminal sits on its sheet too.
- Projects moved from the top bar into the sidebar, each with a coloured initial, so long names are no longer cut. Files fold away under Files.
- The chat reads calmer: Claude's replies in a book face, its steps as quiet lines with a coloured dot (edits show +/− and open on click), your messages in a soft lit bubble, and a round message box.
- The preview starts with a file card (kind, name, folder) and only Open and •••; Run, Type Path, Reveal in Finder, Whole Window, Close and the view (Rendered / Source / Changes) are in •••. Code uses the Aurora colours, Markdown reads like a document.
- CSV and TSV open as a table: the header stays on top, numbers are right-aligned with a small bar for their size, identifiers stay text. Edit as Spreadsheet (in •••) opens the editor.
- Keep Awake and New File left the top bar; both are in ⌘K (New File is still ⌘N). While the Mac is kept awake, a small reminder shows.
- ⌘K is solid now, so the chat behind it does not show through.

## 0.17.6

- Edit or take back a message while Claude works. A message you send while Claude is busy now waits in Fawn ("Waiting for Claude to finish") with Edit, Remove and Send now, and goes out by itself when Claude is free. Claude reads such messages only when its turn ends anyway; Send now hands it over at once, and Claude takes it in during its turn (it then shows in the chat as well).
- Edit a message Claude already answered: point at it and click Edit. Fawn opens Claude's rewind at that message and asks "Go back to before this message?" with Claude's own choices (restore the conversation, summarize, never mind; restoring code is never chosen for you). The message comes back to the box to edit and send. The chat then shows the conversation as it stands, without the replies that were undone.
- The chat follows the conversation Claude is in: after a rewind the old branch is left out, and messages from before a compaction stay.
- A menu button pressed the moment the menu appears is no longer lost: if the same menu is still there a moment later, Fawn chooses again.
- Numbered menus without key help (like the rewind confirmation) show as buttons.

## 0.17.5

(0.17.4 did not build and was not published; its changes are here.)

- Answer Claude's questions in your own words from the chat. When a question has "Type something", write your answer in the message box and press Enter (or click Write my own answer…); Fawn picks that option, types it and confirms. Options below a divider ("Chat about this") show as buttons too. The question card in the conversation then shows the question and your answer.
- Messages no longer merge. Sent quickly one after another, the Enter of one could arrive while Claude was still taking it in, so two messages went as one. Messages now go out one at a time, and if a message is still sitting in Claude's box, Enter is pressed again.
- The chat catches up the moment Fawn comes to the front (macOS slows windows that are behind others).

## 0.17.3

- Files in the chat: right-click a file named in a message or a card for Preview, Open in Default App, Reveal in Finder, Copy Path and Add to Message. Pointing at a card's file shows a Finder button. Click still previews it.
- More file names become links: paths relative to the project (`src/chat.ts`), ~/ paths, and absolute or quoted paths in plain text, in Claude's replies and in your own messages. Only files that exist are linked.

## 0.17.2

- Quick commands work in the chat view. Commands that open a panel in Claude's terminal (/usage, /model, /config, /status…) now show that panel in the chat, with Close (Esc) and Show terminal; before, nothing appeared and the next message went into the panel. A message written while a panel is open closes it first, then goes to Claude. Commands like /park and /clear showed already; the chat now looks for their result right away.

## 0.17.1

Chat view fixes, found by testing it end to end against a real Claude:
- Menus without numbers (Claude's folder trust question and other newer prompts) now show as buttons. Before, they were missed, and the Enter of the next message answered them: a message could pick "No, exit" and Claude closed, or simply vanish. Buttons now move the menu's cursor and press Enter, for numbered menus too.
- While Claude shows a menu, a message you write stays in the box with "Answer Claude's question first" instead of going into the menu.
- Your message shows the moment you send it (Sending…, Queued when Claude is busy) and is replaced by Claude's own copy, usually within half a second. If Claude never gets it, it says Not delivered, with Retry and Show terminal.
- With Claude not running, a message starts Claude (in this terminal's conversation) and waits until it is ready. It is never typed into the shell.
- Faster: the chat checks for news every 0.3 s right after you send and while Claude works (1.5 s when quiet), and shows Claude's own status line ("Thinking… 12s · ↓ 300 tokens") while it works.
- Each Claude terminal now remembers its own conversation and resumes exactly that one when Fawn starts again. Before, every Claude terminal of a project continued the latest conversation, so two terminals could end up in the same one.
- Files dropped on the chat go into its message box, not into the hidden terminal.
- No more errors in the first seconds after a fresh start.

## 0.17.0

- Chat view for Claude. Switch a Claude terminal between Chat and Terminal above it, or with ⌘K (Show Claude as Chat / Show Claude's Terminal); new Claude terminals open the way you last chose. The chat shows your messages and Claude's replies as formatted text, and what it did as compact cards: files it looked at grouped in one line, edits with their diff (small ones open), new files, commands with the last line of their output (failures open), its plan, web reads and agents. Paths open in the preview. A permission or choice menu becomes buttons; the first is highlighted, and Answer in the terminal is always there. Working and Waiting for you show by the message box, with Stop (Esc). The box takes pasted images and dropped files; Enter sends, Shift-Enter adds a line, and slash commands work. It is the same Claude as the terminal, read from its own transcript, so switching is instant and loses nothing; the queue, status dots and notifications work as before.
- PDFs open again: pages are drawn with pdf.js instead of WebKit's PDF plugin, which did not show them. Zoom with −, + and Fit (⌘−, ⌘+, ⌘0), page number as you scroll, selectable text. Pages are drawn as they come into view and freed when far away. The page tools stay.
- Text files (.txt) read like a page: no line numbers, a text face at a comfortable measure, titles (underlined, # or in capitals), lists with hanging indents, quotes, rules and links (⌘-click) given shape, and lines aligned with spaces kept monospaced. Still editable as before.

## 0.16.0

The editor grows into a light code editor, without more on screen:
- Edit with Claude: select code and press ⌘K (or Edit in the selection bar), say what to change. Claude rewrites just that part (it gets the file for context but no tools), and the change shows inline, old in red and new in green, with Keep and Undo for each part or all at once. Nothing is saved until ⌘S.
- Run This File (⌘R, or ▶ in the preview bar): Python (with the project's .venv), shell, Node, Ruby and Swift files run in a free terminal of the project; SQL files open in the data panel. A failure there gets the Ask Claude bar.
- File history: Fawn keeps earlier versions of a file when it first opens, before and after you save, and when Claude or Codex changes it (30 days, 40 versions per file). Show File History (⌘K or right-click a preview tab) lists them with a diff against now, Restore and Copy.
- Code folding (chevrons appear when you point at the gutter), faint indent guides, completion from the language and the words in the file, a quiet matching-bracket highlight, and a one-line header that names the function or class you are scrolled into (click it to go there).
- Go to Symbol (⌘⇧O): the file's functions, classes, methods, Markdown headings, SQL tables, views and CTEs.
- Format on save with the project's own ruff, black or Prettier, only when the project configures one, and only after you allow that formatter once.
- When a command fails in a terminal (zsh), a bar at the top of the terminal says which one and offers Ask Claude: it types the command, the folder, the exit status and the output into Claude (starting Claude in the project if needed), without Enter, so you add what you want. Not for commands whose non-zero exit is an answer (grep, diff, test), for ⌃C, or for programs you leave yourself (vim, ssh, a bare python). Also in ⌘K.

## 0.15.0

⌘K does much more:
- Recently used commands come first; typing also finds files the agent just changed and files you opened lately. Commands also answer to other words, some Turkish ("dal", "kaydet", "uyanık").
- Git: Commit All Changes (you write the message), Push (publishes a new branch), Pull, Fetch, Switch Branch (local and remote, newest first), New Branch, Stash Changes, Apply Last Stash, Undo Last Commit (keeps the changes), Copy Branch Name. What happened shows at the bottom of the window.
- Terminal: Rename, Duplicate, Close Others, Move to Project, Restart Claude or Codex (continuing the session), Stop What Is Running (⌃C), Copy All Terminal Text, Scroll to Top or Bottom, Copy or open the working folder, New Terminal in the previewed file's folder, Go to Project.
- Settings: turn notifications, smart copy, copy on select, Apple Notes, the git row, the prompt library, .venv activation, the data panel and more on or off; cursor style; keep the Mac awake for 1, 2, 4 or 8 hours; turn off phone control.
- Schedule a Task… opens the task queue with the clock ready.
- ⌘O lists the files you opened lately in the project before you type.

- Scheduled tasks: in the task queue, the clock next to Add sends a task at a time you choose: once, every day, every weekday or every week. At that time it joins the queue as the next task and goes out as soon as the agent is free; a paused queue pauses again after it. If the Mac was asleep or Fawn closed for more than an hour past the time, or the agent is not running, it waits in the queue and you are told. Scheduled tasks are listed in the queue (Send Now, remove) and on the phone.
- Phone: a line drawn across the terminal (Claude's input box) is one line the width of the phone, no longer several lines of dashes.

## 0.14.0

- Tableau workbooks (.twb) and data sources (.tds) open with an outline above the XML: calculated fields with readable formulas (field ids shown as their names), parameters, data sources with their connection and table, worksheets, and dashboards with the sheets on them. Search covers names and formulas, in Turkish and English; click an item to select it in the XML.
- Large text files open whole up to 64 MB (was 2 MB).
- A web page that refuses to be shown inside another app (X-Frame-Options, frame-ancestors) no longer leaves the preview blank: it says why and offers Open in Window, a Fawn window of its own where the page works normally, logins included. The button is also on every web preview.

Phone:
- Read files on the phone: Browse files on the project page, search by name, open folders. Markdown is shown formatted (links to other notes open them), code as text with wrap and text size, pictures as pictures. Only files inside a project open in Fawn can be read, and each one is noted in the activity log.
- The files button on a terminal lists what the agent changed in its last run. From any file, Mention in Claude puts `@path` in the message field.
- Sturdier: polls no longer pile up on a slow network, the terminal is redrawn only when it changed (a selection or scroll position survives), the PIN pad keeps your digits while a poll runs, an error message goes away once Fawn answers again, the keyboard no longer covers the message field, the chosen project is remembered by folder, and a question you answered does not flash back.

## 0.13.0

Editing files in the preview:
- Unsaved edits stay with their tab when you switch to another file (● on the tab). Closing the tab or quitting asks Save, Don't Save or Cancel.
- When Claude or Codex changes a file you are editing, a bar says so: Reload, Compare (both versions in one view, choose per change) or Keep Mine. Saving never silently overwrites their change.
- A thin strip next to the line numbers marks lines changed since the last commit: green new, blue changed, red removed.
- Select text and a bar appears above it: bold, italic, strikethrough, code, link, headings, lists and quotes for Markdown (also in the rendered view), and Ask Claude / Copy for any file. A .txt file offers to become Markdown first, since plain text cannot keep formatting.
- ⌘L types the file, the line numbers and the selection into the project's agent; you add the question.
- ⌥-click adds a cursor, ⌘D adds the next match, ⌃G goes to a line.
- Find and replace across the project's files (⌘⇧H), with a preview of every changed line and a box per file.

Preview tabs: drag to reorder, right-click for Close Others, Copy Path and Reveal in Finder, ⌥⌘← / ⌥⌘→ to step through them, ⌘W in the preview closes its tab instead of the terminal. When more than 12 are open, the one unused longest closes, never one with unsaved edits.

Agent status on project and terminal tabs: amber when it asks you something or waits for a permission, green when it finished and you have not looked, grey while it works. Questions are recognised in Turkish and English, with or without a question mark, including options listed after the question and permission menus on screen. Hover a tab to read the question.

The title bar is quieter: Keep Awake and New File are icons (Keep Awake shows the time left while on), and the repository button moved to ⌘K (type "GitHub").

## 0.12.3

- ⌘-click opens file names Claude prints as links (blue). They point to plain paths like `datahub-ops/notes.txt`, which Fawn ignored before.
- Files an agent sends to a text editor (`open -e`, `open -t`, `open -a TextEdit`, VS Code, Cursor, Sublime Text, BBEdit and others) show in Fawn's preview too. Other apps (Safari, Preview, Xcode...) still get them.
- Settings › Terminal: open file names in the terminal with a plain click. Off by default, so selecting text never opens anything; ⌘-click always works and web links always need ⌘.

Fixes from a deep security review of the whole app:
- A file whose name contains control characters (^C, Enter, ESC) can no longer type commands when dropped into a terminal or inserted as a path: such names are written as `$'…'` escapes.
- Python environments: permission is asked per environment, not per project, and Fawn never looks for a `.venv` above the project folder.
- Data panel: SQL can no longer run shell commands or write files through the sqlite3 shell (`-safe`), and read only holds for PostgreSQL too (transaction and SET statements are refused while read only).
- Git: repositories whose own settings (including included files and worktree config) name programs to run are left alone; signature checks and submodules are never run in the background.
- The preview reads only regular files: a device or a named pipe can no longer freeze the app.
- Word documents cannot restyle the rest of the window; previewed documents cannot take over elements of the Settings window.
- Opening scripts, apps, installers or web shortcuts from the file tree asks first. A terminal link opens without asking only when its text is an address on the same host.

Phone control, after a penetration test (details in docs/phone-security.md): Reset Pairing keeps the wrong-PIN count, nothing (not even a photo) is saved once phone control is off, the photo cap holds under parallel uploads, an action the server gave up on is never carried out later, and a failed restart turns phone control off cleanly.

## 0.12.2

Phone control, after a review by someone trying to break it (details in docs/phone-security.md):
- Fawn has its own small HTTP server for phone control, with limits on connections, time and size. Before, one request without the pairing key could crash Fawn, and half-sent requests or idle connections could freeze phone control.
- A queue started from the phone pauses at the time limit too; requests on their way when phone control turns off do nothing.
- Sessions end after 30 minutes without use by the wall clock, also while the Mac sleeps.
- The Tailscale address comes from Tailscale itself; another VPN is never taken for it. Plain Wi-Fi mode is gone.
- Requests without a key no longer count towards the lockout, so a web page cannot lock your phone out.
- Text sent from the phone is always stripped of control characters; the activity log lists only actions that happened; at most 100 phone photos are kept, for a week.
- A notification when phone control comes back on after Fawn restarts.
- Five wrong PINs per time window, also across Sign Out Phones, a new PIN or a relaunch. A link with something other than a pairing key no longer unpairs the phone.

## 0.12.1

Fixes from an independent security review of everything added since 0.8.2 (details in docs/phone-security.md):
- Queued tasks and to-dos are typed into terminals without control characters, so hidden escape sequences in a to-do or file name cannot turn into keystrokes.
- Paths added to a task are quoted for the shell; `tasks.csv` keeps formula-like cells as text.
- The `open` catcher refuses file names with line breaks and reads its inbox with a limit.
- A terminal link whose text differs from its address asks before opening.
- iMessage notifications no longer carry text from the agent's reply.
- Fawn asks once per project before activating its Python environment (`.venv`) in new terminals.

## 0.12.0

- The task queue keeps what the agent said at the end of each task: three lines under the task (click for all of it), in "Finished earlier" and as a Result column in `tasks.csv`.
- When Claude or Codex ends on a question ("Shall I also fix the other two?"), the notification says it is asking you, with the question, on the Mac and by iMessage if that is on. A queued task that ends on a question is marked "Asked" and you are told; the queue goes on.
- Running processes (⌘K, or a terminal's menu): what runs in each terminal (agents, their background shells, dev servers), with memory, age and a Stop button, and how much memory the Mac has free. Nothing on screen otherwise; when memory runs low (under 10% free, or 4 GB of swap) Fawn tells you once every two hours, naming the biggest process.
- Paste an image or drop files from Finder into a queued task or a to-do: Fawn keeps a copy in its data folder and puts the path in the text, so the task still works after the original is deleted.

## 0.11.0

- To-dos (⌘⇧E, or the list button in the sidebar): kept in the Fawn list of Apple Reminders, so they sync to your iPhone and Mac. A to-do added in Fawn starts with the project's name and shows under that project; ones added on the phone show under "No project". Tick, edit (double-click), delete, pick a due time for a Reminders notification, or send one to the task queue. The first use asks to allow Fawn to control Reminders.
- ⌘-click opens paths an agent wrote relative to a subfolder it worked in (`data/report.xlsx` for `demo-dashboards/data/report.xlsx`): when a path is not next to the terminal or at the project root, Fawn finds the project file that ends with it.
- Task queue: no longer waits forever while Claude's background jobs run. The status line under Claude ticks every second, so the terminal never went quiet and the next task was never sent; Fawn now asks Claude's and Codex's transcript whether the last turn has ended.
- Task queue: drag waiting tasks to change their order. Every task shows when it was added, sent and finished (and how long it took). Finished tasks are kept for good in `tasks.jsonl` in Fawn's data folder, even after Clear; open "Finished earlier in this project" at the bottom of the queue to see them. "Open as table" shows every finished task from all projects as `tasks.csv` (date, project, agent, task, minutes), ready to sort, query in the data panel or open in Excel.
- Keep Awake (top right, or ⌘K): keeps the Mac awake for 1 to 12 hours so agents keep working while you are away. The screen can still turn off and lock; the button counts down, and the time left survives a restart. Closing the lid still sleeps the Mac unless an external display is connected.
- When an agent runs `open notes.md` in a Fawn terminal, the file shows in Fawn's preview instead of jumping to another app (VS Code, for one). Folders, web pages, apps and `open` with options still go to macOS. Settings › Terminal can turn this off. Applies to terminals opened after updating.

## 0.10.1

- ⌘-click opens relative paths with Turkish (or any) letters and with & % = ~ # in their names, like `t&b-ortak/archive/notes.txt`.
- The Fawn logo sits at the top left, next to the window buttons.

## 0.10.0

- The task queue knows when a task is really done: it reads Claude's and Codex's own session files instead of guessing from quiet output. A permission question or a long command no longer sends the next task early, and starting a queue while the agent is busy no longer skips the first task.
- Everything opened in the preview stays as a tab above it, per project.
- New file (⌘N, or New File at the top right): a plain-text file kept until you save it; the name you save it under sets the format.
- The preview follows the open file: when an agent or git changes it, the new version shows, at the same scroll position. Unsaved edits are never replaced.
- File links that agents print open in the preview (⌘-click) instead of the system's default app.
- Relative paths at the end of a sentence are clickable, and resolve from the project root too.
- Removed: screenshot to the agent (⌘⇧2) and the past conversations button. Claude's and Codex's menus still offer Choose a Session.

## 0.9.0

- The task queue is redesigned: a clear status with one action (Start, Pause or Resume), a progress bar, numbered task cards that show what is done, what is running and what is next, removing single tasks, and a composer where Enter adds a task.
- Project secrets are removed. The data panel keeps database passwords itself, entered in the connection form and stored in the Keychain.
- Phone control shuts down before answering the fifth wrong PIN.
- Includes everything listed under 0.8.1 and 0.8.2, which were not published (a release check caught a timing problem in a test).

## 0.8.2

- The project overview no longer opens by itself when switching projects; click the project name or use ⌘K › Project Overview.
- AGENTS.md gives Codex the same repository rules as CLAUDE.md.

## 0.8.1

- Spreadsheets: font names from a workbook can no longer carry extra CSS into the grid.
- Database answers larger than 16 MB are refused with a clear message instead of filling memory.
- Releases now run clippy and the Rust tests before building.
- More tests: URL opener, session ids, grid styles, conversation picker; some code moved into smaller modules.

## 0.8.0

Phone control, hardened after an independent security review ([details](docs/phone-security.md)):

- A 6-digit PIN is required on the phone; five wrong PINs turn phone control off. Sessions last 12 hours, or 30 minutes without use, and "Sign Out Phones" ends them all.
- Listens only on the Tailscale address (tunnel interface only); plain Wi-Fi only if allowed in Settings, with a clear warning.
- Always turns itself off after 1, 4, 12 or 24 hours; never longer, checked on every request; restarting Fawn does not extend it.
- Activity log in Settings and a notification for every phone action, refused request, PIN failure, lockout and expiry. Typed text is never logged or shown.
- Only the exact bound address is accepted as Host; failed requests are counted per device; request bodies are not read before the PIN.
- Queues started from the phone pause when phone control turns off.
- A test loads the phone page in a stub browser, and real HTTP attack tests run against the server in CI.

## 0.7.0

- Command palette (⌘K): every action in one searchable list, with its shortcut. Clear Terminal moves to ⌘⇧K.
- Python environments: new terminals activate the project's `.venv` (or `venv`) on their own, after your own zsh startup files. Turn off in Settings.
- Data panel (optional, off by default; turn on in Settings): SQL on SQLite databases, the project's CSV and Excel files (join them like tables), ClickHouse and PostgreSQL. Read only unless you untick it. Passwords come from the project's Keychain secrets. Copy results or open them in the spreadsheet editor. Open it from ⌘K or a file's right-click menu; it has no button of its own.
- Search everywhere no longer fails on text with a capital Turkish İ.

## 0.6.0

- Phone: when Claude or Codex asks for permission, the question and its options appear as large buttons; one tap answers.
- Phone: the task queue of a terminal, with adding tasks, start and pause.
- Phone: send a photo to the agent. It is resized on the phone, checked to be an image on the Mac and its path typed into the terminal.
- Settings has a place for a Buy Me a Coffee link, shown once the page exists.

## 0.5.3

- Phone: terminal names in the list are left-aligned.

## 0.5.2

- The phone page is now Fawn on the phone: projects along the top, Claude and Codex buttons that open or start the project's agent, terminals with their icons, status and queue progress, and a terminal screen with Fawn's colours, a strip to switch terminals, quick commands, Enter, Esc, arrows, Tab and ⌃C, and a message box. Swipe from the left edge to go back.

## 0.5.1

- Phone control from anywhere: when Tailscale runs on the Mac, the pairing code uses its address, so the phone reaches Fawn over mobile data or any Wi-Fi. Without Tailscale it keeps working on the same Wi-Fi.
- "Keep this Mac awake while phone control is on" (on by default): the screen may turn off, the Mac does not go to sleep while it is plugged in.
- Launcher labels can no longer overflow their buttons in a narrow sidebar.

## 0.5.0

- Phone control: turn it on in Settings, scan the code with your iPhone and you can see every terminal, read what it printed, send a message or a quick command, press Enter, Esc or ⌃C, all from the phone on the same Wi-Fi. Off by default; protected by a pairing key kept in the Keychain, rate limited, and refuses requests from other web sites.
- iMessage when an agent finishes, with the files it changed, sent from your own Messages app.
- Task queue (⌘⇧L): line up prompts for an agent; each one is sent when the previous one is done. The terminal shows its progress, like 2/5.
- What changed: when an agent finishes, the notification and the project overview list the files that run touched, one click from their diff.
- Screenshot to the agent (⌘⇧2): select part of the screen and its path is typed into the terminal. Pasting an image (⌘V) does the same, and dropping files types their paths.
- New project (+ in the project bar): a folder laid out like an existing project, with its Claude commands, hooks, skills and Codex setup, CLAUDE.md and AGENTS.md written for the new project, module folders with for-claude/CLAUDE.md, history.md and archive, plus git and a Python environment if you like. Credentials and data are never copied.
- No more alert sound when copying in the terminal: ⌘C, ⌘V and ⌘A are handled by Fawn itself.
- The sidebar launchers no longer overlap: Claude and Codex on one row, tools on the next.

## 0.4.0

- Secrets: keep each project's passwords and keys in the macOS Keychain (key button in the sidebar). New terminals of the project get them as environment variables, so scripts and agents use `$DB_PASSWORD` without the value being in a file or in the chat. Values that appear on screen are masked. Import from a `.env` or `credentials.md` file, then move that file to the Trash.
- Project overview: switching to a project shows where you left off: recent Claude and Codex conversations with Resume, branch and uncommitted changes, open tasks from the notes, running servers and quick commands. Click the project name to see it again.
- Review changes (⌘⇧G): every changed file with its diff, stage or unstage, discard, commit, push. Optional, in Settings.
- Prompt library (⌘;): saved prompts with `{{placeholders}}` Fawn asks you to fill in, sent to the current terminal. Edit them as one Markdown page. Optional, in Settings.
- Search everywhere (⌘⇧F): terminal output of every project, all notes, the current project's files and every past Claude and Codex conversation, in one list.

## 0.3.3

- Saved commands are now quick commands: a click types them into the current terminal and presses Enter, so `/park` goes straight to the Claude you are looking at. ⌥⌘1–9 sends them from the keyboard; ⌥-click still runs one in a new terminal.
- ⌘-click any file path in the terminal to open it, wherever it is on your Mac: paths with spaces (such as iCloud's "Mobile Documents") and paths wrapped onto the next row now work. Folders open in Finder.
- The folder button above the file tree now works both ways: it opens the top-level folders, or closes everything that is open.
- Fawn no longer passes the environment of the app that started it into its terminals. Started from inside Claude Code, Fawn's own Claude sessions used to stop saving their conversations.

## 0.3.2

- Images open again in every folder: PNG, JPEG, SVG, GIF, WebP, HEIC, TIFF, BMP, ICO, AVIF.
- Almost any other file previews through macOS Quick Look: Pages, Keynote, Numbers, PowerPoint, Photoshop, fonts, 3D models and more.
- Rich text and older documents (RTF, DOC, ODT) show as formatted text; zip and tar archives list their contents; property lists show as XML.
- More audio formats: Opus, AIFF, CAF.

## 0.3.1

- ⌘⌫ deletes the whole line in the terminal, ⌥⌫ the previous word. ⌘← and ⌘→ jump to the start and end of the line, ⌥← and ⌥→ move by word.
- "Type Path for AI" in notes works with any assistant.

## 0.3.0

- A real spreadsheet editor: fonts, sizes, bold, italic, underline, strikethrough, text and fill colours, alignment, wrapping, borders, merged cells, number formats (₺, $, €, percent, dates like 15.03.2023), more or fewer decimals.
- Formulas with hundreds of functions (SUM, IF, VLOOKUP, XLOOKUP, ROUND, dates, text…), recalculated as you type, with a formula bar. Click cells while typing a formula to insert references.
- Select ranges by dragging or with ⇧ and the arrows, ⌘-arrows jump to the edge of the data. Copy and paste with Excel and Google Sheets, or within Fawn keeping formulas and formatting.
- Sum, average and count of the selection, find in sheet, sort, freeze panes, insert and delete rows and columns, resize and auto-fit columns, add and rename sheets, undo and redo.
- Only the visible cells are drawn, so large sheets stay fast. Formatting and formulas survive saving.
- Code files are now editable in the preview: ⌘S saves, Fawn asks before discarding unsaved changes.
- PDF page tools: rotate, delete and extract pages, and add other PDFs at the end.
- New Spreadsheet, New Document and New Note on any folder.
- Notes: read and write modes, tick tasks directly, type the notes path for Claude, and a copy of every project's notes in Apple Notes (folder "Fawn").
- Sessions: quitting saves everything, including terminal scrollback. On launch Fawn asks whether to restore your projects, terminals, open files and Claude and Codex conversations. Choose "always" or "never" in Settings.
- The preview can take the whole window (⌘⇧M) for spreadsheets, documents and PDFs.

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
