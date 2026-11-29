# Contributing

Thanks for helping. Read [CLAUDE.md](CLAUDE.md) first: it holds the rules every change follows (zero cost, light, English UI, security). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains where things live.

## Set up

You need an Apple Silicon Mac with:

- Node 22 (`.nvmrc` pins it)
- Rust stable (`brew install rust` or rustup)
- Xcode Command Line Tools (`xcode-select --install`), not the full Xcode

```sh
git clone https://github.com/kaan4dev/fawn.git
cd fawn
npm install
npm run tauri dev
```

`tauri dev` reloads the UI when you save a file under `src/` and rebuilds the Rust side when you change `src-tauri/`.

## Before you push

```sh
npm run check                                   # TypeScript + unit tests
cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test
```

CI runs the same checks plus `npm audit` and `cargo audit` on every push and pull request.

## Conventions

- Plain TypeScript, no UI framework. Load anything heavy with `import()` where it is used.
- Every Rust command that runs a process or reads many files uses `spawn_blocking`.
- Pure logic goes in its own module with tests in `tests/` (see `copy.ts`, `sheet.ts`).
- UI text is English, sentence case. Errors say what happened and what to do next.
- One topic per commit, written in the imperative ("Add file search", not "Added").

## Releasing

Maintainers only. Releases are built by GitHub Actions from a version tag.

```sh
npm version 0.4.0           # updates package.json and creates the tag
git push --follow-tags
```

The Release workflow builds the app, signs the update and publishes the release. Installed copies offer the update on their next launch. Add the changes to `CHANGELOG.md` before tagging.
