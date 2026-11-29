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
- Add a folder as a project; switch with ⌘1–9. Each project remembers its terminals, open folders and preview.
- As many terminals per project as you like. Rename, reorder by dragging, move one to another project, reopen a closed one with ⌘⇧T.
- Split view (⌘D) puts two terminals side by side.
- Saved commands per project (`npm run dev`, `python etl.py --dry-run`) run with one click.
- A list of the servers running in the project, with their ports. Click to preview, or stop one.

**Claude and Codex**
- Every project has its own Claude and Codex. ⌘J switches between them.
- Start a new conversation, continue the last one, or pick any past conversation of the project by its first message.
- ⌘⇧Enter sends one prompt to both and shows them side by side.
- A running agent breathes; a finished one turns amber in the sidebar and the project tabs. In the background, you get a notification.
- Both start without permission prompts by default. Turn that off per agent in Settings.

**Files**
- Project file tree with git markers for changed files. The preview shows exactly what changed.
- Quiet code preview with search, rendered Markdown, images, PDFs, audio and video.
- Excel and CSV: view and edit cells, then save. Word: faithful view, and editing for text, headings, lists and tables.
- Right-click any file to convert it: Markdown to Word, HTML or text; Word to Markdown; CSV, Excel and JSON into each other; images between PNG, JPEG, HEIC, TIFF and more.
- Notes for each project, saved as you type.
- ⌘O finds any file by name. ⌥-click a file to type its path into the terminal.

**Terminal**
- ⌘F searches the scrollback. ⌘-click a URL or a `file.py:42` path to open it.
- Copying code from Claude or Codex rejoins the lines they wrap at the screen edge and drops their margin, so it pastes as written. ⌘⇧C copies exactly what is on screen.
- ⌘+ and ⌘− change the text size. Font size, cursor, shell and more in Settings (⌘,).

## Shortcuts

| Keys | Action |
|---|---|
| ⌘1–9, ⌘⇧[ ⌘⇧] | Switch project |
| ⌃1–9, ⌃Tab, ⌘[ ⌘] | Switch terminal |
| ⌘T, ⌘W, ⌘⇧T | New, close, reopen terminal |
| ⌘J | Claude ↔ Codex |
| ⌘⇧Enter | Ask Claude and Codex together |
| ⌘D, ⌘⇧D | Split view, close split |
| ⌘P | Go to any terminal |
| ⌘O | Find a file |
| ⌘F | Find in terminal |
| ⌘⇧N | Project notes |
| ⌘K | Clear terminal |
| ⌘+, ⌘−, ⌘0 | Text size |
| ⌘B | Show or hide the sidebar |
| ⌘, | Settings |
| Esc | Close the preview (outside a terminal) |

## Privacy

Fawn makes one kind of network request: on launch it asks GitHub whether a newer release exists. Notes are stored only on your Mac, in `~/Library/Application Support/dev.kaan4.fawn`. Nothing is collected or sent anywhere else.

## Build from source

See [CONTRIBUTING.md](CONTRIBUTING.md). In short, with Node 22 and Rust installed:

```sh
npm install
npm run tauri dev
```

How the code is organised is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

[MIT](LICENSE). Built with [Tauri](https://tauri.app), [xterm.js](https://xtermjs.org), [CodeMirror](https://codemirror.net), [ExcelJS](https://github.com/exceljs/exceljs), [docx-preview](https://github.com/VolodymyrBaydalka/docxjs), [Mammoth](https://github.com/mwilliamson/mammoth.js) and [docx](https://github.com/dolanmiu/docx).
