# Security

## Reporting

Please report security problems privately through [GitHub's private vulnerability reporting](https://github.com/kaan4dev/fawn/security/advisories/new), not in a public issue. Include what you found, how to reproduce it and the version of Fawn. You will get a reply within a week.

## What Fawn protects against

Fawn is a terminal, so the commands you type run with your permissions; that is the point. What Fawn must prevent is something you only *look at* running code:

- File contents in the preview (Markdown, Word, spreadsheets, SVG, PDFs) and web pages from local servers must not be able to run commands or read your files.
- File names, git remotes, session titles and terminal output must not be able to inject commands.
- Updates are only installed when their signature matches the public key built into the app.
- Project secrets stay in the macOS Keychain and are handed only to that project's terminals.
- Phone control can type into terminals, so it is off until turned on and turns itself off after a time you choose. It listens only on the Tailscale address, needs the pairing key and a PIN (five wrong PINs turn it off), refuses other web sites and allows only a fixed set of actions, each logged and notified on the Mac. Details and tests: [docs/phone-security.md](docs/phone-security.md).

How this is done is described under "Security notes" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Supported versions

Only the latest release receives fixes. Fawn updates itself, so staying current is automatic.
