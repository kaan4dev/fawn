<p align="center"><img src="assets/icon.png" width="112" alt="Fawn icon"></p>

<h1 align="center">Fawn</h1>

<p align="center">A light macOS terminal for working across projects with Claude Code and Codex.</p>

<p align="center">
  <a href="https://github.com/kaan4dev/fawn/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/kaan4dev/fawn?label=download"></a>
  <a href="https://github.com/kaan4dev/fawn/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/kaan4dev/fawn/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="macOS 13+, Apple Silicon" src="https://img.shields.io/badge/macOS-13%2B%20Apple%20Silicon-555">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-555">
</p>

Projects run across the top. Each one keeps its own terminals, its own Claude and Codex conversations, its file tree and the file you were last looking at. Switch projects and all of it comes back at once. Fawn is a 4 MB download and is free, with no accounts, telemetry or paid services.

## Install

With [Homebrew](https://brew.sh):

```sh
brew tap kaan4dev/fawn https://github.com/kaan4dev/fawn
brew trust kaan4dev/fawn
brew install --cask kaan4dev/fawn/fawn
```

Homebrew asks you to trust a tap it does not ship itself, once. The cask installs the latest release and clears macOS's download flag so Fawn opens the first time. Fawn then updates itself; `brew uninstall --cask fawn` removes it.

Or by hand:

1. Download `Fawn_x.y.z_aarch64.dmg` from the [latest release](https://github.com/kaan4dev/fawn/releases/latest).
2. Open it and drag **Fawn** to **Applications**.
3. The first time, right-click Fawn in Applications and choose **Open**. macOS asks because Fawn is not notarized (notarization requires a paid Apple account, and Fawn stays free). If macOS still refuses, run once:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Fawn.app
   ```

Fawn updates itself. When a new release is out it offers to install it on launch, or use **Fawn › Check for Updates…**.

Requires an Apple Silicon Mac with macOS 13 or later. Nothing else: no Xcode, no Homebrew.

## What you get

**Projects and terminals**
- Add a folder as a project, or create a new one laid out like your existing projects (agent commands, hooks, skills, module folders), and switch with ⌘1–9. Each project remembers its terminals, open folders and preview.
- As many terminals per project as you like. Rename, reorder by dragging, move one to another project, reopen a closed one with ⌘⇧T.
- Split view (⌘D) puts two terminals side by side.
- Quick commands per project: one click types `/park`, `/clear` or `npm test` into the current terminal and presses Enter; ⌥⌘1–9 does it from the keyboard. ⌥-click runs one in a new terminal instead.
- A list of the servers running in the project, with their ports. Click to preview, or stop one.

**Where you left off**
- Click a project's name for its overview: recent Claude and Codex conversations with Resume, branch and changes, open tasks from the notes, running servers.
- Search everywhere (⌘⇧F): every terminal, every project's notes, the project's files and all past conversations.
- Review changes (⌘⇧G): diffs, stage, discard, commit and push without leaving Fawn.

**From your phone**
- Turn on phone control in Settings and scan the code: your iPhone shows every terminal and what it printed, and you can send Claude a message, a quick command, Enter or ⌃C. It works from anywhere through the free Tailscale app, asks for your PIN, turns itself off after the time you choose and tells the Mac about everything the phone does. How it is protected: [docs/phone-security.md](docs/phone-security.md).
- When an agent asks for permission, answer it from the phone with one tap.
- Add tasks to an agent's queue and start or pause it from the phone.
- Take a photo (an error on another screen, a whiteboard) and hand it to the agent.
- Get an iMessage when an agent finishes, with the files it changed.

<p>
  <img src="docs/images/phone-home.png" width="260" alt="Fawn on the phone: projects, Claude and Codex, terminals with their status">
  &nbsp;
  <img src="docs/images/phone-terminal.png" width="260" alt="A Claude terminal on the phone with quick commands, keys and a message box">
  &nbsp;
  <img src="docs/images/phone-approve.png" width="260" alt="Answering Claude's permission question from the phone">
</p>

**Claude and Codex**
- Show Claude as a chat (the Chat | Terminal switch above the terminal, or ⌘K): your messages and its replies, what it read, ran and changed as compact cards with diffs, permission prompts as buttons, Stop, and a message box that takes pasted images and dropped files. It is the same running Claude as the terminal, so switching loses nothing and slash commands still work.
- Every project has its own Claude and Codex. ⌘J switches between them.
- Start a new conversation, continue the last one, or pick any past conversation of the project by its first message.
- ⌘⇧Enter sends one prompt to both and shows them side by side.
- A task queue (⌘⇧L) sends the next prompt each time the agent finishes: leave a list running overnight. "Finished" is read from Claude's and Codex's own session files, so a question for you or a long command never counts as done. Drag waiting tasks to reorder them; every task keeps when it was added and finished, and finished tasks stay listed per project.
- Running processes (⌘K): what each terminal runs and the memory it takes, with a Stop button; Fawn tells you when memory runs low.
- To-dos (⌘⇧E) live in the Fawn list of Apple Reminders, so they are on your iPhone and ticking one off anywhere shows everywhere. Each to-do is filed under its project; one click sends it to the task queue.
- When an agent finishes, Fawn lists the files that run changed.
- Pasting an image or dropping files types their paths.
- A prompt library (⌘;) keeps your best instructions, with `{{placeholders}}` filled in when you use them.
- A running agent breathes; a finished one turns amber in the sidebar and the project tabs. In the background, you get a notification.
- Both start without permission prompts by default. Turn that off per agent in Settings.

**Files**
- Project file tree with git markers for changed files. The preview shows exactly what changed.
- Everything you open in the preview stays as a tab above it, per project. ⌘N (or New File, top right) starts a plain-text file; saving it asks for the name, and the extension sets the format.
- Preview almost any file: code with search, rendered Markdown, images (including SVG and HEIC), PDFs, audio and video, RTF and older Word files, archive contents, and everything else Quick Look can show, from Keynote to fonts.
- A spreadsheet editor that can replace Excel for everyday work: fonts, colours, borders, merged cells, number formats in ₺, $ and €, hundreds of formulas, sorting, freezing, copy and paste with Excel and Google Sheets, sum and average of the selection. Large sheets stay fast.
- Word: faithful view, and editing for text, headings, lists and tables. Code files: edit and save with ⌘S.
- PDF: pages drawn by pdf.js with zoom and selectable text; rotate, delete and extract pages, combine PDFs.
- Text files read like a page: a text face and a comfortable measure, titles, lists, quotes and links given shape, columns kept aligned. Still editable.
- Right-click any file to convert it: Markdown to Word, HTML or text; Word to Markdown; CSV, Excel and JSON into each other; images between PNG, JPEG, HEIC, TIFF and more.
- Notes for each project, saved as you type, with tasks you can tick. They are copied to Apple Notes (folder "Fawn") so you have them on your phone.
- Quit any time: Fawn saves everything, including what was on each terminal, and offers to restore it next time.
- ⌘O finds any file by name. ⌥-click a file to type its path into the terminal.

**Data (optional)**
- Turn on the data panel in Settings to run SQL against SQLite files, the project's CSV and Excel files, ClickHouse and PostgreSQL. Read only by default, passwords kept in the Keychain, results one click from the spreadsheet editor.

**Terminal**
- ⌘F searches the scrollback. ⌘-click a URL or a `file.py:42` path to open it.
- Copying code from Claude or Codex rejoins the lines they wrap at the screen edge and drops their margin, so it pastes as written. ⌘⇧C copies exactly what is on screen.
- New terminals activate the project's Python `.venv` on their own.
- ⌘K finds any action. ⌘+ and ⌘− change the text size. Font size, cursor, shell and more in Settings (⌘,).

## Shortcuts

| Keys | Action |
|---|---|
| ⌘1–9, ⌘⇧[ ⌘⇧] | Switch project |
| ⌃1–9, ⌃Tab, ⌘[ ⌘] | Switch terminal |
| ⌘T, ⌘W, ⌘⇧T | New, close, reopen terminal |
| ⌘J | Claude ↔ Codex |
| ⌘⇧Enter | Ask Claude and Codex together |
| ⌥⌘1–9 | Send quick command 1–9 to the current terminal |
| ⌘D, ⌘⇧D | Split view, close split |
| ⌘P | Go to any terminal |
| ⌘⇧F | Search everywhere |
| ⌘⇧G | Review changes |
| ⌘; | Prompt library |
| ⌘⇧L | Task queue |
| ⌘⇧E | To-dos |
| ⌘O | Find a file |
| ⌘F | Find in terminal |
| ⌘N | New file (plain text; the name you save it under sets the format) |
| ⌘⇧N | Project notes |
| ⌘⇧M | Preview uses the whole window |
| ⌘K | Command palette: every action |
| ⌘⇧K | Clear terminal |
| ⌘⌫, ⌥⌫ | Delete the line, the previous word |
| ⌘← ⌘→, ⌥← ⌥→ | Start or end of line, move by word |
| ⌘+, ⌘−, ⌘0 | Text size |
| ⌘B | Show or hide the sidebar |
| ⌘, | Settings |
| Esc | Close the preview (outside a terminal) |

## Privacy

Fawn makes one kind of network request: on launch it asks GitHub whether a newer release exists. If you turn on phone control, Fawn also listens on port 47110 of its Tailscale address (no other network) for your paired phone. Notes and your saved session are stored on your Mac, in `~/Library/Application Support/dev.kaan4.fawn`. If you keep "Copy project notes to Apple Notes" on, notes also go to Apple Notes and, through it, to your iCloud. Nothing is collected or sent anywhere else.

## Build from source

See [CONTRIBUTING.md](CONTRIBUTING.md). In short, with Node 22 and Rust installed:

```sh
npm install
npm run tauri dev
```

How the code is organised is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

[MIT](LICENSE). Built with [Tauri](https://tauri.app), [xterm.js](https://xtermjs.org), [CodeMirror](https://codemirror.net), [ExcelJS](https://github.com/exceljs/exceljs), [docx-preview](https://github.com/VolodymyrBaydalka/docxjs), [Mammoth](https://github.com/mwilliamson/mammoth.js) and [docx](https://github.com/dolanmiu/docx).
