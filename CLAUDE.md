# Fawn: rules for working in this repo

## 1. Zero cost, always

Fawn must never cost anything to build, ship, run or update. This is the most important rule.

- No paid services, APIs, hosting, CDNs, analytics, crash reporting or certificates.
- No Apple Developer Program: Fawn is ad-hoc signed and not notarized. Do not add notarization.
- Builds and releases run only on GitHub Actions in this public repo, where they are free. Do not add self-hosted or larger (paid) runners, and do not make the repo private: private repos have limited Actions minutes.
- Updates are served from GitHub Releases (`latest.json`). Do not add an update server.
- Dependencies must be free and open source (MIT, BSD, Apache, ISC, MPL). Check the license before adding one.
- Prefer what macOS already ships (`sips`, `textutil`, `lsof`, `git`, WebKit) over new dependencies.

## 2. Commits

- Never add an AI agent (Claude, Codex or any other) as co-author, and no "Generated with" lines, in commits or PRs.
- Commit as `kaan4dev` with the GitHub noreply address (set in this repo's local git config).

## 3. Light

Fawn should stay small and use little memory.

- Load heavy libraries (spreadsheets, Word, Markdown editor) with dynamic `import()` only when a file needs them.
- No frameworks for the UI: plain TypeScript and CSS.
- Poll gently (seconds, not milliseconds) and skip work while the window is hidden.

## 4. Interface

- All UI text is English, sentence case, plain verbs. Errors say what happened and what to do.
- Visual language: Aurora. A night base with soft teal and violet light behind it; the sidebar, terminal and preview are rounded, slightly see-through sheets separated by space, not lines. Fewer controls on screen: rarely used actions live in ⌘K or a ••• menu. Status colours keep their meaning: `--signal` (amber) only means "an agent is waiting for you", `--done` (quiet green) only means "an agent finished and you have not looked yet". Teal/violet is the brand light (send button, your messages, focus), never a status. No emoji, no all-caps labels.

## 5. Security

- The webview can write to terminals, so never render untrusted HTML without DOMPurify, and keep the web preview iframe sandboxed without `allow-same-origin`.
- `open_url` only opens http(s). `open_external` only opens existing local paths.
- Anything that reaches a shell (session ids, shell paths) is validated first.

## Releasing

```sh
npm run check                        # types + tests
(cd src-tauri && cargo test)
npm version 0.x.y                    # bumps package.json; tauri.conf.json reads it
git push --follow-tags               # the Release workflow builds and publishes
```

The updater signing key lives at `~/.tauri/fawn.key` and in the `TAURI_SIGNING_PRIVATE_KEY` secret. Losing it means installed copies can no longer update.
