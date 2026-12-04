# Phone control: security

Phone control lets a paired phone read Fawn's terminals and type into them. Terminals often run Claude or Codex with permission prompts turned off, so **whoever can type into a terminal can run any command on the Mac**. Everything below exists because of that.

## How a request gets in

```
iPhone (Safari, Home Screen app)
  │  WireGuard tunnel (Tailscale): encrypted end to end, from any network
  ▼
Fawn on the Mac, port 47110, bound to the Tailscale address only
  0. Deadline passed (at most 24 hours after turning on)       → server stops
  1. Host header must be exactly the bound address            → else 403
  2. Pairing key (256 bit, from the QR code), constant-time   → else 401, logged, limited per device
  3. PIN session (12 hours, or 30 minutes without use)        → else "enter PIN", body never read
  4. Action must be one of a fixed list                        → else 400
  5. The app validates the action's input and logs it          → notification on the Mac
  ▼
Terminal
```

## Controls

| Control | What it stops |
|---|---|
| Off by default; turns itself off after 1, 4, 12 or 24 hours (never longer, checked on every request). Restarting Fawn never extends the window. | A forgotten, always-on door. |
| Listens only on the Tailscale address, as Tailscale itself reports it and only if that address is on a tunnel interface (another VPN or a Wi-Fi network handing out 100.64.x.x addresses is never mistaken for Tailscale). There is no plain Wi-Fi mode. | Anyone on a café, hotel or office network: they cannot even connect. |
| Fawn's own HTTP server with fixed limits: 32 connections (8 per address), the request head within 5 seconds and 8 KB, a body read only after the key and PIN checks and only up to its limit, no chunked bodies, no keep-alive, every request on its own thread. | Crashing or freezing phone control (or Fawn) without the key: huge declared bodies, half-sent requests, floods of idle connections. |
| Traffic through Tailscale (WireGuard). | Reading or changing traffic on the way, on any network. |
| Pairing key: 256 random bits, in the Keychain, sent in a header (never in a URL the server sees). Reset in Settings. | Guessing; old links after a reset. |
| PIN: required for every new session; stored as salt + 100,000 rounds of SHA-256 in the Keychain. Guesses are checked one at a time, even when sent in parallel. Five wrong PINs in one time window turn phone control off: the count is not reset by a correct PIN, by Sign Out Phones, by changing the PIN or by relaunching Fawn; only by turning phone control on again yourself. | A lost or stolen phone; someone who obtained the pairing link. |
| Sessions expire after 12 hours, or 30 minutes without use, by the wall clock (time asleep counts); "Sign Out Phones" on the Mac ends them all. | A phone left unlocked; a session token that leaked once. |
| Host check: only the exact address the server is bound to. | DNS rebinding from a web page open in a browser. |
| Requests with a wrong key are counted per device: a noisy device is slowed down without locking out the real phone. Requests without any key (which any web page can send) are not counted. | Denial of service by spamming the port. |
| Custom headers on every API call (no simple cross-site request can carry them), no CORS headers. | Cross-site requests from other web pages. |
| Fixed list of actions: list terminals, read output, send text, saved commands, a few keys, answer a permission question with one key, task queue, photo. | Anything else (files, settings, secrets) is not reachable. |
| Photos: at most 12 MB, type taken from the file's bytes (JPEG, PNG, HEIC), saved under Fawn's data folder; deleted after a week, at most 100 kept. | Using an upload to write other files. |
| Activity log on the Mac and a notification for every action, refused request, PIN failure, lockout and expiry. The text typed on the phone is never logged or shown (only its length), so it cannot appear on the lock screen. | Something happening without the user noticing. |
| Queues started from the phone pause when phone control turns off for any reason (turned off, time limit, wrong PINs). Requests still on their way when it turns off do nothing. | Work continuing unattended after the window closes. |
| Phone page: strict Content Security Policy, all terminal text inserted as text, never as HTML. | Terminal output or project names running script on the phone. |

## Tested

`cargo test` runs real HTTP attacks against a real server on 127.0.0.1 (`remote::attacks`), with fake app hooks so nothing touches the user's Keychain:

- requests without the key, with a wrong key, with the key but no PIN, with a forged session, and with a rebinding Host header never reach the app;
- unknown actions and malformed bodies are refused;
- four wrong PINs count down, the fifth turns the server off, and the right PIN no longer works afterwards;
- a PIN is not even checked without the pairing key;
- oversized bodies, path tricks and GET requests are refused.

`remote::tests` covers the gate decisions, session expiry, lockout, PIN hashing, Host names and photo types.

## Independent reviews

Two separate reviews read the code without knowing the author's conclusions. The first (app-wide) found and led to fixes for script execution through Word files and disguised PDFs, Markdown forms and styles, git config programs, and a predictable temporary file. The second (this feature) found and led to fixes for: Wi-Fi addresses in the Tailscale range, a shared failure counter that allowed locking out the phone, sessions that stayed valid while the phone sat unlocked, a possible "never expires" state, randomness that could fail open, reading request bodies before checking the PIN, Host names other than the bound address, typed text in the log and notifications, and queues outliving phone control.

A third review (December 2026, everything added since 0.8.2: the `open` catcher, to-dos in Reminders, the task queue and its history, running processes, files in tasks) found nothing severe and led to these fixes in 0.12.1:
- Text typed into a terminal as a prompt (queued tasks, to-dos sent to the queue) is stripped of control characters, so a to-do or file name with a hidden escape sequence cannot end the paste early and turn into keystrokes. Reminders refuses such titles from Fawn too.
- File paths put into a task are shell-quoted like dropped files.
- `tasks.csv` keeps cells that start like a formula (`=`, `+`, `-`, `@`) as text, for Excel and Numbers.
- The `open` catcher hands file names containing a line break to macOS instead of reading them as two paths, and reads its inbox with a size limit.
- A link printed in a terminal whose text differs from its address asks before opening.
- iMessage notifications no longer include text from the agent's reply; it stays in the notification on the Mac.
- A project's Python environment (`.venv`) is no longer activated without asking: Fawn asks once per project, because the activate script of a cloned repository can run any command.

A fourth review (December 2026, phone control only, by someone trying to break it) found that one request without the key could crash Fawn (the HTTP library allocated whatever body size a request claimed) and that half-sent requests or idle connections could freeze phone control. Fawn now uses its own small HTTP server with the limits above, and the attack tests send exactly those requests. The same review led to: queues pausing at the time limit, requests on their way being dropped once phone control is off, wall-clock session limits, Tailscale's address taken from Tailscale itself, no plain Wi-Fi mode, no lockout from requests without a key, text typed from the phone always stripped of control characters, the activity log written only for actions that happened, a cap on stored photos, and a notification when phone control comes back after a restart.

A fifth review checked the new server the same way and found nothing severe. Its smaller findings are fixed: restarting no longer gives fresh PIN guesses, a client trickling bytes cannot hold a connection past two seconds, nothing happens after the deadline even mid-request, the phone takes only a real 64-digit key from a link (and asks before replacing one), random bytes come from the kernel without opening a file, and only photos may be larger than 64 KB.

A sixth review (December 2026, a penetration test of the finished feature) found nothing critical, high or medium: no request without the key and a PIN session reached the app, and nothing crashed. Its small findings are fixed: Reset Pairing keeps the wrong-PIN count, a photo is not saved once phone control is off, the 100-photo cap holds under parallel uploads, and an action the server already gave up on (after 5 seconds) is not carried out later. If restarting phone control fails, it is turned off cleanly and phone queues pause. The attack tests now also send 2,400 malformed requests from 16 threads at once, race requests against Turn Off, and check that a flood of idle connections holds at most 8 connections.

## What remains

- **The phone itself.** If the phone is unlocked and an attacker also knows the PIN, they have the access you have. Use a phone passcode and a PIN that is not your phone's.
- **Your Tailscale account.** Someone who takes it over can add a device to your network. They still need the pairing key and the PIN. Turn on two-step verification in Tailscale.
- **The PIN is six digits.** It stops guessing over the network (five tries). Someone who could read the Keychain item could try all million PINs offline in seconds, but they would then already be on your Mac with your login.
- **The phone keeps the pairing key and session in Safari's storage for the address `http://<Tailscale address>:47110`.** If the phone's Tailscale is off and it joins a hostile network that answers on that same address, a fake page could read them. They are useless without access to your Tailscale network. Keep Tailscale on on the phone while phone control is on.
- **The Mac is awake and unlocked** while you are away. Phone control does not change that; it only adds a way in, guarded as above.

## Checklist before leaving the Mac

1. Tailscale on, on the Mac and the phone; two-step verification on the Tailscale account.
2. A PIN set in Fawn › Settings › Phone.
3. A time limit that matches how long you will be away.
