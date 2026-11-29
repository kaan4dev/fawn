# Fawn

A macOS terminal for people who work across several projects with Claude Code and Codex.

Projects run across the top. Each project keeps its own terminals, its own Claude and Codex sessions, its own file tree and the file you were last looking at. Switching projects brings all of it back at once.

## What it does

- **Projects, not windows.** Add a folder as a project and switch with ⌘1–9. Every project remembers its terminals, open folders and preview.
- **Claude and Codex one click away.** Each project has its own Claude and Codex. ⌘J flips between them. Start a new session, continue the last one or choose an older one. Both start with permission prompts skipped by default; you can turn that off per agent.
- **Know when an agent is done.** A running agent breathes; a finished one turns amber, in the sidebar and in the project tabs. When Fawn is in the background you also get a notification.
- **Several terminals per folder.** Open as many as you need, rename them, drag to reorder, move one to another project. ⌃1–9 or ⌃Tab to switch.
- **Split view.** ⌘D puts two terminals side by side, for example Claude next to Codex.
- **Ask both.** ⌘⇧Enter sends the same prompt to Claude and Codex in the current project.
- **Files without leaving the terminal.** A file tree for the project, a quiet code preview with search, rendered Markdown, images, PDFs and media. Files an agent changes are marked, and the preview can show exactly what changed.
- **Find any file.** ⌘O searches the project by name. ⌘P jumps to any terminal in any project.
- **Saved commands.** Keep the commands you run in each project and start them with a click.

## Install

Download the latest `Fawn_x.y.z_aarch64.dmg` from [Releases](https://github.com/kaan4dev/fawn/releases/latest), open it and drag Fawn to Applications. Fawn needs an Apple Silicon Mac.

Fawn is not notarized by Apple yet, so macOS blocks the first launch. Either right-click Fawn in Applications and choose **Open**, or run once:

```sh
xattr -dr com.apple.quarantine /Applications/Fawn.app
```

After that Fawn updates itself: when a new release is published it offers to install it on launch.

## Shortcuts

| | |
|---|---|
| ⌘1–9 | Switch project |
| ⌘⇧[ / ⌘⇧] | Previous / next project |
| ⌃1–9, ⌃Tab | Switch terminal in this project |
| ⌘[ / ⌘] | Previous / next terminal |
| ⌘T / ⌘W | New / close terminal |
| ⌘⇧T | Reopen closed terminal |
| ⌘J | Claude ↔ Codex |
| ⌘D / ⌘⇧D | Split view / close split |
| ⌘⇧Enter | Send a prompt to Claude and Codex |
| ⌘O | Find a file |
| ⌘P | Go to any terminal |
| ⌘B | Show or hide the sidebar |
| ⌘K | Clear the terminal |
| Esc | Close the preview (outside the terminal) |
| ⌥-click a file | Type its path into the terminal |

## Build from source

Requires Node 20+, Rust and the Xcode Command Line Tools.

```sh
npm install
npm run tauri dev      # run in development
npm run tauri build    # build Fawn.app and a .dmg
```

Built with [Tauri 2](https://tauri.app), [xterm.js](https://xtermjs.org) and [CodeMirror 6](https://codemirror.net).

## License

MIT
