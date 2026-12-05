//! Phone control. When turned on, a tiny web server lets a paired phone see the terminals and
//! type into them. Defences, in order: it listens only on the Tailscale address (there is no
//! plain Wi-Fi mode), every request needs the 256-bit pairing key, every session starts with a
//! PIN (5 wrong PINs turn phone control off), sessions and the whole feature expire, other web
//! sites are refused by Host, and only a fixed set of actions exists. Every action is reported
//! to the webview, which logs it and notifies the Mac. The HTTP layer (`http.rs`) is Fawn's
//! own, with explicit limits on connections, time and size.
mod http;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

pub const PORT: u16 = 47110;
const PAGE: &str = include_str!("phone.html");
const MAX_PIN_FAILURES: u32 = 5;
const SESSION_HOURS: u64 = 12;
const KEYCHAIN: &str = "Fawn";

/// Requests waiting for the webview's answer, by id.
type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<(u16, String)>>>>;

#[derive(Default)]
pub struct Remote {
    inner: Mutex<Option<Running>>,
    pending: Pending,
    generation: AtomicU64,
}

struct Running {
    server: Arc<http::Stopper>,
    token: String,
    awake: Option<std::process::Child>,
    address: String,
    via: &'static str,
    until: u64,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(c) = self.awake.as_mut() { let _ = c.kill(); let _ = c.wait(); }
        self.server.stop();
    }
}

#[derive(Serialize, Clone)]
struct Ask {
    id: u64, action: String, body: String,
    /// ms since the epoch: after this the server has given up, so the app must not act.
    deadline: u64,
}

/// Security events for the activity log: paired, pin-failed, locked, expired.
#[derive(Serialize, Clone)]
struct Event { kind: &'static str, detail: String }

#[derive(Serialize)]
pub struct Info {
    on: bool,
    url: Option<String>,
    qr: Option<String>,
    via: Option<&'static str>,
    awake: bool,
    /// Seconds since the epoch when phone control turns itself off; 0 = never.
    until: u64,
    has_pin: bool,
    tailscale: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOpts {
    keep_awake: bool, wifi: bool, until: u64,
    /// Wrong PINs already entered in this time window: restarting (Sign Out Phones, a new PIN,
    /// relaunching Fawn) must not hand out fresh guesses. 0 only when the user turns it on.
    #[serde(default)]
    failures: u32,
}

fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

fn random_token() -> String {
    let mut buf = [0u8; 32];
    // The kernel's random bytes, without opening a file (works when file descriptors run out).
    // Never fall back to predictable bytes.
    assert_eq!(unsafe { libc::getentropy(buf.as_mut_ptr().cast(), buf.len()) }, 0, "no system randomness");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Compare without leaking how many leading characters matched.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// This Mac's Tailscale address, if Tailscale is running: what Tailscale itself reports, and
/// only if that address is really on a tunnel interface. Another VPN's 100.64.0.0/10 address
/// (Cloudflare WARP, for one) is never taken for Tailscale. Cached for 10 seconds.
pub fn tailscale_ip() -> Option<String> {
    static CACHE: Mutex<Option<(Instant, Option<String>)>> = Mutex::new(None);
    if let Some((at, ip)) = CACHE.lock().unwrap().as_ref() && at.elapsed() < Duration::from_secs(10) { return ip.clone(); }
    let ip = (|| {
        let cli = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
            .into_iter().find(|p| std::path::Path::new(p).is_file())?;
        let out = std::process::Command::new(cli).args(["ip", "-4"]).output().ok().filter(|o| o.status.success())?;
        let ip = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_string();
        let ifc = std::process::Command::new("/sbin/ifconfig").output().ok()?;
        tunnel_addresses(&String::from_utf8_lossy(&ifc.stdout)).contains(&ip).then_some(ip)
    })();
    *CACHE.lock().unwrap() = Some((Instant::now(), ip.clone()));
    ip
}

/// 100.64.0.0/10 addresses on tunnel interfaces (utun*). Some Wi-Fi networks also hand out
/// such addresses on en0; those never count.
pub fn tunnel_addresses(ifconfig: &str) -> Vec<String> {
    let mut iface = "";
    let mut out = vec![];
    for line in ifconfig.lines() {
        if !line.starts_with(char::is_whitespace) { iface = line.split(':').next().unwrap_or(""); continue; }
        if !iface.starts_with("utun") { continue; }
        let Some(ip) = line.trim().strip_prefix("inet ").and_then(|r| r.split_whitespace().next()) else { continue };
        let p: Vec<u8> = ip.split('.').filter_map(|x| x.parse().ok()).collect();
        if p.len() == 4 && p[0] == 100 && (64..128).contains(&p[1]) { out.push(ip.to_string()); }
    }
    out
}

fn qr_svg(text: &str) -> Option<String> {
    let qr = qrcodegen::QrCode::encode_text(text, qrcodegen::QrCodeEcc::Medium).ok()?;
    let n = qr.size();
    let border = 2;
    let mut d = String::new();
    for y in 0..n { for x in 0..n { if qr.get_module(x, y) { d += &format!("M{},{}h1v1h-1z", x + border, y + border); } } }
    Some(format!(r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {s} {s}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="{d}" fill="#000"/></svg>"##, s = n + border * 2))
}

/// Only plain IPs, localhost and *.local names: stops a web page elsewhere from reaching
/// the server through a rebinding domain.
fn host_ok(host: &str) -> bool {
    let h = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    h == "localhost" || h.ends_with(".local") || h.ends_with(".ts.net") || h.parse::<std::net::IpAddr>().is_ok() || h.trim_matches(|c| c == '[' || c == ']').parse::<std::net::IpAddr>().is_ok()
}


// ------------------------------------------------------------------ PIN

/// Slow, salted hash: a leaked Keychain item should not give the PIN away instantly.
fn pin_hash(salt: &str, pin: &str) -> String {
    let mut h: Vec<u8> = Sha256::digest(format!("{salt}:{pin}").as_bytes()).to_vec();
    for _ in 0..100_000 { h = Sha256::digest(&h).to_vec(); }
    h.iter().map(|b| format!("{b:02x}")).collect()
}

fn stored_pin() -> Option<(String, String)> {
    let v = security_framework::passwords::get_generic_password(KEYCHAIN, "phone-pin").ok()?;
    let s = String::from_utf8(v).ok()?;
    let (salt, hash) = s.split_once(':')?;
    Some((salt.to_string(), hash.to_string()))
}

fn valid_pin(pin: &str) -> bool { pin.len() == 6 && pin.chars().all(|c| c.is_ascii_digit()) }

#[tauri::command]
pub fn remote_set_pin(pin: String) -> Result<(), String> {
    if !valid_pin(&pin) { return Err("The PIN must be exactly 6 digits.".into()); }
    if pin.chars().all(|c| c == pin.chars().next().unwrap()) || "0123456789".contains(&pin) || "9876543210".contains(&pin) {
        return Err("Choose a PIN that is not a repeated or consecutive sequence.".into());
    }
    let salt = random_token()[..32].to_string();
    let value = format!("{salt}:{}", pin_hash(&salt, &pin));
    security_framework::passwords::set_generic_password(KEYCHAIN, "phone-pin", value.as_bytes()).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ gate

/// What the server does with a request, decided without side effects so it can be tested.
#[derive(Debug, PartialEq)]
pub enum Gate { Page, Forbidden, Unauthorized, LockedOut, Pin, NeedPin, Api }

/// A session ends 12 hours after the PIN, or after 30 minutes without use.
const IDLE_MINUTES: u64 = 30;

/// Wall-clock seconds: an `Instant` stops while the Mac sleeps, which would stretch the limits.
pub struct Session { created: u64, used: u64 }

pub struct Shield {
    token: String,
    /// The address the server is bound to; any other Host is refused.
    host: String,
    sessions: HashMap<String, Session>,
    /// Failed attempts per source address, so one noisy device cannot lock out the phone.
    failures: HashMap<std::net::IpAddr, Vec<Instant>>,
}

impl Shield {
    pub fn decide(&self, ip: std::net::IpAddr, host: &str, url: &str, method: &str, key: &str, session: &str) -> Gate {
        let bare = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
        if !host_ok(host) || bare != self.host { return Gate::Forbidden; }
        if method == "GET" && (url == "/" || url.starts_with("/?")) { return Gate::Page; }
        if self.failures.get(&ip).is_some_and(|v| v.iter().filter(|t| t.elapsed() < Duration::from_secs(60)).count() > 20) { return Gate::LockedOut; }
        if method != "POST" || !same(key, &self.token) { return Gate::Unauthorized; }
        if url == "/pin" { return Gate::Pin; }
        if url != "/api" { return Gate::Unauthorized; }
        let t = now();
        let live = self.sessions.get(session).is_some_and(|s| t.saturating_sub(s.created) < SESSION_HOURS * 3600 && t.saturating_sub(s.used) < IDLE_MINUTES * 60);
        if live { Gate::Api } else { Gate::NeedPin }
    }

    fn failed(&mut self, ip: std::net::IpAddr) -> bool {
        let v = self.failures.entry(ip).or_default();
        v.retain(|t| t.elapsed() < Duration::from_secs(60));
        v.push(Instant::now());
        let first = v.len() == 1; // first failure from this address this minute: worth a log line
        self.failures.retain(|_, v| v.iter().any(|t| t.elapsed() < Duration::from_secs(60)));
        first
    }
}

// ------------------------------------------------------------------ commands

#[tauri::command]
pub fn remote_info(state: State<'_, Remote>) -> Info {
    let guard = state.inner.lock().unwrap();
    let has_pin = stored_pin().is_some();
    let tailscale = tailscale_ip().is_some();
    match guard.as_ref() {
        Some(r) => {
            let url = Some(format!("http://{}:{PORT}/#{}", r.address, r.token));
            let qr = url.as_deref().and_then(qr_svg);
            Info { on: true, url, qr, via: Some(r.via), awake: r.awake.is_some(), until: r.until, has_pin, tailscale }
        }
        None => Info { on: false, url: None, qr: None, via: None, awake: false, until: 0, has_pin, tailscale },
    }
}

#[tauri::command]
pub fn remote_stop(state: State<'_, Remote>) {
    state.generation.fetch_add(1, Ordering::SeqCst);
    state.inner.lock().unwrap().take();
}

fn pairing_token() -> String {
    match security_framework::passwords::get_generic_password(KEYCHAIN, "phone-pairing") {
        Ok(t) if t.len() == 64 => String::from_utf8(t).unwrap_or_else(|_| random_token()),
        _ => {
            let t = random_token();
            let _ = security_framework::passwords::set_generic_password(KEYCHAIN, "phone-pairing", t.as_bytes());
            t
        }
    }
}

/// Turn phone control on. Needs a PIN; listens on the Tailscale address only (`wifi` is ignored).
#[tauri::command]
pub fn remote_start(app: AppHandle, state: State<'_, Remote>, opts: StartOpts) -> Result<Info, String> {
    remote_stop(state.clone());
    if stored_pin().is_none() { return Err("Set a 6-digit PIN first.".into()); }
    // Always a deadline, at most 24 hours ahead.
    if opts.until <= now() || opts.until > now() + 24 * 3600 + 120 { return Err("Choose how long phone control should stay on (up to 24 hours).".into()); }
    // Tailscale only: plain Wi-Fi is unencrypted, and a page served at the same address on
    // another network could read what the phone stored.
    let _ = opts.wifi;
    let (address, via) = (tailscale_ip().ok_or("Tailscale is not running on this Mac. Open Tailscale, sign in, then try again.")?, "tailscale");
    // Bind to that one address only: other networks this Mac is on cannot even connect.
    let server = http::Server::bind(&address, PORT).map_err(|e| format!("Could not open port {PORT}: {e}"))?;
    let alive = server.stopper.alive();
    let token = pairing_token();
    let awake = opts.keep_awake.then(|| std::process::Command::new("/usr/bin/caffeinate")
        .args(["-i", "-s", "-w", &std::process::id().to_string()]).spawn().ok()).flatten();
    *state.inner.lock().unwrap() = Some(Running { server: server.stopper.clone(), token: token.clone(), awake, address, via, until: opts.until });
    let generation = state.generation.load(Ordering::SeqCst);
    let hooks = app_hooks(app.clone(), state.pending.clone());
    let pin = stored_pin();
    let bound = state.inner.lock().unwrap().as_ref().map(|r| r.address.clone()).unwrap_or_default();
    let until = opts.until;
    let rx = server.rx;
    let failures = opts.failures.min(MAX_PIN_FAILURES - 1);
    std::thread::spawn(move || serve(rx, alive, token, bound, until, pin, failures, hooks));
    {
        // Turn off at the deadline, unless phone control was restarted or stopped meanwhile.
        let app3 = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(20));
            use tauri::Manager;
            let st = app3.state::<Remote>();
            if st.generation.load(Ordering::SeqCst) != generation { break; }
            if now() >= opts.until {
                remote_stop(st);
                let _ = app3.emit("remote-event", Event { kind: "expired", detail: "Phone control turned itself off at the time you set.".into() });
                break;
            }
        });
    }
    Ok(remote_info(state))
}

/// Forget the pairing: phones paired before stop working. Restarts with a new link if on.
#[tauri::command]
pub fn remote_reset(app: AppHandle, state: State<'_, Remote>, failures: Option<u32>) -> Result<Info, String> {
    let _ = security_framework::passwords::delete_generic_password(KEYCHAIN, "phone-pairing");
    // Wrong PINs keep counting within the window: a new key does not mean new guesses.
    let running = state.inner.lock().unwrap().as_ref().map(|r| StartOpts { keep_awake: r.awake.is_some(), wifi: false, until: r.until, failures: failures.unwrap_or(0) });
    match running { Some(o) => remote_start(app, state, o), None => Ok(remote_info(state)) }
}

/// The webview's answer to a relayed request.
#[tauri::command]
pub fn remote_respond(state: State<'_, Remote>, id: u64, status: u16, body: String) {
    if let Some(tx) = state.pending.lock().unwrap().remove(&id) {
        let _ = tx.send((status, body));
    }
}

#[derive(Deserialize)]
struct Req { action: String, #[serde(default)] body: serde_json::Value }

/// Saves a photo sent by the phone and returns its path.
pub type PhotoHook = Box<dyn Fn(&serde_json::Value) -> Result<String, String> + Send + Sync>;

/// What the server needs from the app; swapped for fakes in the attack tests.
pub struct Hooks {
    pub event: Box<dyn Fn(&'static str, String) + Send + Sync>,
    /// Relay an allowed action to the webview and wait for its answer.
    pub ask: Box<dyn Fn(String, String) -> (u16, String) + Send + Sync>,
    pub photo: PhotoHook,
    /// Turn phone control off (after too many wrong PINs).
    pub stop: Box<dyn Fn() + Send + Sync>,
}

fn app_hooks(app: AppHandle, pending: Pending) -> Hooks {
    let (a1, a2, a3, a4) = (app.clone(), app.clone(), app.clone(), app);
    let next_id = AtomicU64::new(1);
    Hooks {
        event: Box::new(move |kind, detail| { let _ = a1.emit("remote-event", Event { kind, detail }); }),
        ask: Box::new(move |action, body| {
            let id = next_id.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = mpsc::channel();
            pending.lock().unwrap().insert(id, tx);
            let deadline = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) + 5000;
            let _ = a2.emit("remote-request", Ask { id, action, body, deadline });
            let answer = rx.recv_timeout(Duration::from_secs(5)).unwrap_or((504, r#"{"error":"Fawn did not answer."}"#.into()));
            pending.lock().unwrap().remove(&id);
            answer
        }),
        photo: Box::new(move |body| save_photo(&a3, body)),
        stop: Box::new(move || { use tauri::Manager; remote_stop(a4.state::<Remote>()); }),
    }
}

fn json(req: http::Request, status: u16, body: &str) {
    req.respond(status, "application/json", &[("Cache-Control", "no-store")], body.as_bytes());
}

/// What every request of one server run shares. Locked only for decisions, never while
/// reading a body or waiting for the app, so a slow client cannot hold up anyone else.
struct Shared { shield: Shield, pin_failures: u32, over: bool }

struct Ctx { shared: Mutex<Shared>, alive: Arc<AtomicBool>, until: u64, pin: Option<(String, String)>, hooks: Hooks }

impl Ctx {
    /// Stop for good (lockout or deadline): later requests are refused even if still queued.
    fn end(&self) { self.shared.lock().unwrap().over = true; (self.hooks.stop)(); }
    /// Not turned off, restarted or locked.
    fn running(&self) -> bool { self.alive.load(Ordering::SeqCst) && !self.shared.lock().unwrap().over }
    /// Running and inside the time window: only then may anything happen.
    fn on(&self) -> bool { self.running() && now() < self.until }
}

#[allow(clippy::too_many_arguments)]
pub fn serve(rx: std::sync::mpsc::Receiver<http::Request>, alive: Arc<AtomicBool>, token: String, host: String, until: u64, pin: Option<(String, String)>, failures: u32, hooks: Hooks) {
    // PIN failures are counted for the server's whole life: a correct PIN does not reset them.
    let ctx = Arc::new(Ctx {
        shared: Mutex::new(Shared { shield: Shield { token, host, sessions: HashMap::new(), failures: HashMap::new() }, pin_failures: failures, over: false }),
        alive, until, pin, hooks,
    });
    // Each request runs on its own thread; their number is bounded by the connection limits.
    for req in rx.iter() {
        if !ctx.running() { break; }
        let ctx = ctx.clone();
        std::thread::spawn(move || handle(&ctx, req));
    }
}

fn handle(ctx: &Ctx, mut req: http::Request) {
    let event = |kind: &'static str, detail: String| (ctx.hooks.event)(kind, detail);
    // Turned off (or restarted) on the Mac: nothing queued before that is handled.
    if !ctx.running() { return json(req, 410, r#"{"error":"Phone control is off on the Mac."}"#); }
    if now() >= ctx.until {
        json(req, 410, r#"{"error":"Phone control has turned off on the Mac."}"#);
        ctx.end();
        event("expired", "Phone control turned itself off at the time you set.".into());
        return;
    }
    let ip = req.ip;
    let key = req.header("X-Fawn-Token").to_string();
    let gate = ctx.shared.lock().unwrap().shield.decide(ip, req.header("Host"), &req.url, &req.method, &key, req.header("X-Fawn-Session"));
    match gate {
        Gate::Forbidden => return json(req, 403, "{}"),
        Gate::LockedOut => return json(req, 429, r#"{"error":"Too many attempts. Wait a minute."}"#),
        Gate::Unauthorized => {
            // Only a wrong key counts towards the limit: requests without one (any web page
            // can send those) must not lock the real phone out.
            if !key.is_empty() && ctx.shared.lock().unwrap().shield.failed(ip) { event("rejected", format!("Refused a request with a wrong pairing key from {ip}.")); }
            return json(req, 401, r#"{"error":"Pair again: scan the code in Fawn's Settings."}"#);
        }
        // Answer before reading any body: nothing more happens without a PIN session.
        Gate::NeedPin => return json(req, 401, r#"{"error":"Enter your PIN.","pin":true}"#),
        Gate::Page => {
            return req.respond(200, "text/html; charset=utf-8", &[
                ("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
                ("X-Frame-Options", "DENY"),
                ("Referrer-Policy", "no-referrer"),
                ("Cache-Control", "no-store"),
            ], PAGE.as_bytes());
        }
        _ => {}
    }
    let limit = if gate == Gate::Pin { 1024 } else { 16 * 1024 * 1024 };
    let Some(raw) = req.body(limit).and_then(|b| String::from_utf8(b).ok()) else { return json(req, 413, "{}") };
    if gate == Gate::Pin {
        let entered = serde_json::from_str::<serde_json::Value>(&raw).ok().and_then(|v| v["pin"].as_str().map(str::to_string)).unwrap_or_default();
        // Checked and counted under the lock: guesses sent in parallel are still counted one by one.
        let mut sh = ctx.shared.lock().unwrap();
        if sh.over || !ctx.alive.load(Ordering::SeqCst) { drop(sh); return json(req, 410, r#"{"error":"Phone control is off on the Mac."}"#); }
        let ok = ctx.pin.as_ref().is_some_and(|(salt, hash)| valid_pin(&entered) && same(&pin_hash(salt, &entered), hash));
        if ok {
            let session = random_token();
            let t = now();
            sh.shield.sessions.retain(|_, s| t.saturating_sub(s.created) < SESSION_HOURS * 3600);
            sh.shield.sessions.insert(session.clone(), Session { created: t, used: t });
            drop(sh);
            event("paired", "A phone unlocked phone control with the PIN.".into());
            return json(req, 200, &serde_json::json!({ "session": session }).to_string());
        }
        sh.pin_failures += 1;
        let n = sh.pin_failures;
        let left = MAX_PIN_FAILURES.saturating_sub(n);
        if left == 0 { sh.over = true; }
        drop(sh);
        event("pin-failed", format!("Wrong PIN entered on a phone ({n} of {MAX_PIN_FAILURES})."));
        if left == 0 {
            // Shut the door first, then tell the phone: nothing can slip in between.
            ctx.end();
            event("locked", "Phone control turned off after 5 wrong PINs. Turn it on again in Settings when you are sure it was you.".into());
            return json(req, 403, r#"{"error":"Too many wrong PINs. Phone control is now off on the Mac."}"#);
        }
        return json(req, 401, &serde_json::json!({ "error": format!("Wrong PIN. {left} tries left before phone control turns off."), "pin": true }).to_string());
    }
    {
        let session = req.header("X-Fawn-Session").to_string();
        let mut sh = ctx.shared.lock().unwrap();
        if let Some(s) = sh.shield.sessions.get_mut(&session) { s.used = now(); }
    }

    let Ok(mut parsed) = serde_json::from_str::<Req>(&raw) else { return json(req, 400, "{}") };
    // Only a photo is large; everything else is a few kilobytes at most.
    if parsed.action != "photo" && raw.len() > 64 * 1024 { return json(req, 413, "{}"); }
    const ALLOWED: &[&str] = &["state", "tail", "send", "key", "command", "agent", "choose", "queue", "queue-add", "queue-start", "queue-pause", "photo", "files", "file", "find"];
    if !ALLOWED.contains(&parsed.action.as_str()) { return json(req, 400, "{}"); }
    // Reading the body took time: check that phone control is still on before doing anything.
    if !ctx.on() { return json(req, 410, r#"{"error":"Phone control is off on the Mac."}"#); }
    if parsed.action == "photo" {
        match (ctx.hooks.photo)(&parsed.body) {
            Ok(path) => { parsed.action = "attach".into(); parsed.body = serde_json::json!({ "key": parsed.body.get("key"), "path": path }); }
            Err(e) => return json(req, 400, &serde_json::json!({ "error": e }).to_string()),
        }
    }
    // Saving a photo took time too: check once more.
    if !ctx.on() { return json(req, 410, r#"{"error":"Phone control is off on the Mac."}"#); }
    let (status, body) = (ctx.hooks.ask)(parsed.action, parsed.body.to_string());
    json(req, status, &body);
}

/// A photo from the phone: base64 JPEG/PNG/HEIC, at most 12 MB, into Fawn's attachments folder.
fn save_photo(app: &AppHandle, body: &serde_json::Value) -> Result<String, String> {
    use base64::Engine;
    use tauri::Manager;
    let data = body.get("data").and_then(|d| d.as_str()).ok_or("No photo.")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.split(',').next_back().unwrap_or(data)).map_err(|_| "The photo could not be read.")?;
    if bytes.len() > 12 * 1024 * 1024 { return Err("The photo is larger than 12 MB.".into()); }
    let ext = photo_ext(&bytes).ok_or("Only JPEG, PNG and HEIC photos can be sent.")?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("attachments");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // One photo at a time, so parallel uploads cannot all pass the count below.
    static SAVING: Mutex<()> = Mutex::new(());
    let _one = SAVING.lock().unwrap_or_else(|e| e.into_inner());
    // Photos from the phone go after a week, and at most 100 are kept: no filling the disk.
    let mut photos: Vec<(std::time::SystemTime, std::path::PathBuf)> = std::fs::read_dir(&dir).map(|rd| rd.flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("phone-"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path()))).collect()).unwrap_or_default();
    photos.sort();
    let week = std::time::SystemTime::now() - Duration::from_secs(7 * 24 * 3600);
    photos.retain(|(t, p)| if *t < week { std::fs::remove_file(p).is_err() } else { true });
    if photos.len() >= 100 { return Err("100 photos from the phone are waiting in Fawn's attachments folder. Delete some, or wait a week.".into()); }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("phone-{stamp}-{}.{ext}", &random_token()[..8]));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Recognise the image type from its first bytes, never from what the phone claims.
fn photo_ext(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) { Some("jpg") }
    else if b.starts_with(b"\x89PNG") { Some("png") }
    else if b.len() > 12 && &b[4..8] == b"ftyp" && (&b[8..12] == b"heic" || &b[8..12] == b"heix" || &b[8..12] == b"mif1") { Some("heic") }
    else { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    const IP: std::net::IpAddr = std::net::IpAddr::V4(std::net::Ipv4Addr::new(100, 101, 7, 12));

    fn shield() -> Shield {
        let mut s = Shield { token: "k".repeat(64), host: "100.101.7.12".into(), sessions: HashMap::new(), failures: HashMap::new() };
        s.sessions.insert("good".into(), Session { created: now(), used: now() });
        s
    }

    #[test]
    fn gate_blocks_everything_without_key_pin_or_right_host() {
        let s = shield();
        let key = "k".repeat(64);
        let h = "100.101.7.12:47110";
        assert_eq!(s.decide(IP, h, "/", "GET", "", ""), Gate::Page);
        assert_eq!(s.decide(IP, "evil.com", "/", "GET", "", ""), Gate::Forbidden, "DNS rebinding");
        assert_eq!(s.decide(IP, h, "/api", "POST", "", "good"), Gate::Unauthorized, "no key");
        assert_eq!(s.decide(IP, h, "/api", "POST", &"x".repeat(64), "good"), Gate::Unauthorized, "wrong key");
        assert_eq!(s.decide(IP, h, "/api", "GET", &key, "good"), Gate::Unauthorized, "wrong method");
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, ""), Gate::NeedPin, "key alone is not enough");
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, "forged"), Gate::NeedPin, "unknown session");
        assert_eq!(s.decide(IP, h, "/pin", "POST", &key, ""), Gate::Pin);
        assert_eq!(s.decide(IP, h, "/../etc/passwd", "POST", &key, "good"), Gate::Unauthorized);
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, "good"), Gate::Api);
    }

    #[test]
    fn gate_expires_sessions_and_locks_out_guessing() {
        let mut s = shield();
        let key = "k".repeat(64);
        let h = "100.101.7.12:47110";
        s.sessions.insert("old".into(), Session { created: now() - SESSION_HOURS * 3600 - 1, used: now() });
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, "old"), Gate::NeedPin, "12 hours after the PIN");
        s.sessions.insert("idle".into(), Session { created: now(), used: now() - IDLE_MINUTES * 60 - 1 });
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, "idle"), Gate::NeedPin, "30 idle minutes");
        let noisy = std::net::IpAddr::V4(std::net::Ipv4Addr::new(100, 99, 0, 1));
        s.failures.insert(noisy, vec![Instant::now(); 21]);
        assert_eq!(s.decide(noisy, h, "/api", "POST", &key, "good"), Gate::LockedOut);
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, "good"), Gate::Api, "another device's noise does not lock the phone out");
        assert_eq!(s.decide(IP, "100.101.7.13:47110", "/", "GET", "", ""), Gate::Forbidden, "only the bound address");
    }

    #[test]
    fn pins() {
        assert!(valid_pin("482913") && !valid_pin("12345") && !valid_pin("12345a") && !valid_pin("1234567"));
        let a = pin_hash("salt", "482913");
        assert_eq!(a, pin_hash("salt", "482913"));
        assert_ne!(a, pin_hash("salt", "482914"));
        assert_ne!(a, pin_hash("other", "482913"));
        assert!(remote_set_pin("111111".into()).is_err() && remote_set_pin("123456".into()).is_err());
    }

    #[test]
    fn hosts() {
        assert!(host_ok("192.168.1.20:47110"));
        assert!(host_ok("localhost:47110"));
        assert!(host_ok("kaans-mac.local:47110"));
        assert!(host_ok("[::1]:47110"));
        assert!(host_ok("kaans-mac.tail1234.ts.net:47110"));
        assert!(!host_ok("evil.example.com:47110"));
        assert!(!host_ok(""));
    }

    #[test]
    fn tokens() {
        let a = random_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, random_token());
        assert!(same("abc", "abc") && !same("abc", "abd") && !same("abc", "ab"));
    }

    #[test]
    fn finds_tailscale_address() {
        let ifc = "lo0: flags\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags\n\tinet 192.168.1.20 netmask\nutun4: flags\n\tinet 100.101.7.12 --> 100.101.7.12 netmask 0xffffffff\n";
        assert_eq!(tunnel_addresses(ifc), ["100.101.7.12"]);
        assert!(tunnel_addresses("utun1: flags\n\tinet 100.20.0.1 netmask").is_empty(), "outside 100.64.0.0/10");
        assert!(tunnel_addresses("en0: flags\n\tinet 100.72.4.9 netmask 0xffff0000\n").is_empty(), "carrier-grade NAT on Wi-Fi is not Tailscale");
    }

    #[test]
    fn photo_types() {
        assert_eq!(photo_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(photo_ext(b"\x89PNG\r\n"), Some("png"));
        assert_eq!(photo_ext(b"\0\0\0\x18ftypheic0000"), Some("heic"));
        assert_eq!(photo_ext(b"<html>"), None);
    }

    #[test]
    fn qr() {
        assert!(qr_svg("http://10.0.0.2:47110/#abc").unwrap().starts_with("<svg"));
    }
}

/// Real HTTP attacks against a real server on 127.0.0.1, with fake app hooks.
/// Nothing here touches the user's Keychain, PIN or pairing.
#[cfg(test)]
mod attacks {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::io::Write;

    struct Target { held: Arc<dyn Fn() -> usize + Send + Sync>, base: String, addr: std::net::SocketAddr, key: String, asked: Arc<AtomicUsize>, events: Arc<Mutex<Vec<&'static str>>>, stopped: Arc<AtomicUsize>, stopper: Arc<http::Stopper> }

    fn start() -> Target { start_with(now() + 3600, 0) }
    fn start_until(until: u64) -> Target { start_with(until, 0) }

    fn start_with(until: u64, failures: u32) -> Target {
        let server = http::Server::bind("127.0.0.1", 0).unwrap();
        let addr = server.local_addr();
        let held = server.held();
        let base = format!("http://{addr}");
        let key = random_token();
        let salt = "testsalt".to_string();
        let pin = Some((salt.clone(), pin_hash(&salt, "482913")));
        let asked = Arc::new(AtomicUsize::new(0));
        let events = Arc::new(Mutex::new(vec![]));
        let stopped = Arc::new(AtomicUsize::new(0));
        let (a, e, st) = (asked.clone(), events.clone(), stopped.clone());
        let stopper = server.stopper.clone();
        let sp = stopper.clone();
        let hooks = Hooks {
            event: Box::new(move |k, _| e.lock().unwrap().push(k)),
            ask: Box::new(move |_, _| { a.fetch_add(1, Ordering::SeqCst); (200, "{}".into()) }),
            photo: Box::new(|_| Err("no photos in tests".into())),
            stop: Box::new(move || { st.fetch_add(1, Ordering::SeqCst); sp.stop(); }),
        };
        let k = key.clone();
        let (rx, alive) = (server.rx, stopper.alive());
        std::thread::spawn(move || serve(rx, alive, k, "127.0.0.1".into(), until, pin, failures, hooks));
        Target { held, base, addr, key, asked, events, stopped, stopper }
    }

    /// Send raw bytes and return what came back (empty when the server closed the connection).
    fn raw(t: &Target, bytes: &[u8]) -> String {
        use std::io::{Read, Write};
        let mut c = std::net::TcpStream::connect(t.addr).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let _ = c.write_all(bytes);
        let mut out = String::new();
        let _ = c.read_to_string(&mut out);
        out
    }

    fn page_works(t: &Target) -> bool {
        ureq::get(&format!("{}/", t.base)).timeout(Duration::from_secs(3)).call().is_ok_and(|r| r.status() == 200)
    }

    fn post(t: &Target, path: &str, key: &str, session: &str, body: &str, host: Option<&str>) -> (u16, String) {
        let mut r = ureq::post(&format!("{}{path}", t.base)).set("X-Fawn-Token", key).set("X-Fawn-Session", session).set("Content-Type", "application/json");
        if let Some(h) = host { r = r.set("Host", h); }
        match r.send_string(body) {
            Ok(resp) => (resp.status(), resp.into_string().unwrap_or_default()),
            Err(ureq::Error::Status(c, resp)) => (c, resp.into_string().unwrap_or_default()),
            Err(e) => (0, e.to_string()),
        }
    }

    fn session(t: &Target) -> String {
        let (c, body) = post(t, "/pin", &t.key, "", r#"{"pin":"482913"}"#, None);
        assert_eq!(c, 200, "{body}");
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["session"].as_str().unwrap().to_string()
    }

    #[test]
    fn nothing_reaches_the_terminals_without_key_and_pin() {
        let t = start();
        let act = r#"{"action":"send","body":{"key":1,"text":"rm -rf ~","enter":true}}"#;
        assert_eq!(post(&t, "/api", "", "", act, None).0, 401, "no key");
        assert_eq!(post(&t, "/api", &"0".repeat(64), "", act, None).0, 401, "wrong key");
        assert_eq!(post(&t, "/api", &t.key, "", act, None).0, 401, "key without PIN session");
        assert_eq!(post(&t, "/api", &t.key, &"f".repeat(64), act, None).0, 401, "forged session");
        assert_eq!(post(&t, "/api", &t.key, "", act, Some("attacker.example:47110")).0, 403, "rebinding host");
        assert_eq!(t.asked.load(Ordering::SeqCst), 0, "no request may reach the app");
        let s = session(&t);
        assert_eq!(post(&t, "/api", &t.key, &s, act, None).0, 200);
        assert_eq!(t.asked.load(Ordering::SeqCst), 1);
        assert_eq!(post(&t, "/api", &t.key, &s, r#"{"action":"exec","body":{}}"#, None).0, 400, "unknown actions are refused");
        assert_eq!(post(&t, "/api", &t.key, &s, "not json", None).0, 400);
        assert_eq!(t.asked.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn five_wrong_pins_turn_phone_control_off() {
        let t = start();
        for i in 1..=4 {
            let (c, body) = post(&t, "/pin", &t.key, "", r#"{"pin":"000000"}"#, None);
            assert_eq!(c, 401, "try {i}: {body}");
            assert!(body.contains(&format!("{} tries left", 5 - i)));
        }
        let (c, _) = post(&t, "/pin", &t.key, "", r#"{"pin":"111111"}"#, None);
        assert_eq!(c, 403);
        // The server stops before it answers; allow a slow machine a moment to be sure.
        let deadline = Instant::now() + Duration::from_secs(5);
        while t.stopped.load(Ordering::SeqCst) == 0 && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(20)); }
        assert_eq!(t.stopped.load(Ordering::SeqCst), 1, "server stops itself");
        assert_eq!(t.events.lock().unwrap().iter().filter(|e| **e == "locked").count(), 1);
        // Even the right PIN gets nowhere now: nothing is listening.
        assert_eq!(post(&t, "/pin", &t.key, "", r#"{"pin":"482913"}"#, None).0, 0);
    }

    #[test]
    fn a_pin_without_the_pairing_key_is_useless() {
        let t = start();
        assert_eq!(post(&t, "/pin", &"0".repeat(64), "", r#"{"pin":"482913"}"#, None).0, 401);
        let ev = t.events.lock().unwrap();
        assert!(!ev.contains(&"pin-failed") && !ev.contains(&"paired"), "no PIN was even checked");
        assert_eq!(ev.as_slice(), &["rejected"], "the attempt is logged on the Mac");
    }

    #[test]
    fn oversized_and_odd_requests_are_refused() {
        let t = start();
        let big = format!(r#"{{"pin":"{}"}}"#, "9".repeat(4000));
        assert_ne!(post(&t, "/pin", &t.key, "", &big, None).0, 200);
        let s = session(&t);
        assert_eq!(post(&t, "/api/../pin", &t.key, &s, "{}", None).0, 401);
        let get = ureq::get(&format!("{}/api", t.base)).set("X-Fawn-Token", &t.key).set("X-Fawn-Session", &s).call();
        assert!(matches!(get, Err(ureq::Error::Status(401, _))), "GET is not an API method");
    }

    #[test]
    fn a_huge_declared_body_cannot_crash_or_stall_the_server() {
        let t = start();
        // Without the key, with a length no one could allocate: answered, nothing buffered.
        let out = raw(&t, b"POST /api HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000000000000000\r\n\r\nxx");
        assert!(out.starts_with("HTTP/1.1 401"), "{out}");
        // With the key but no session: same.
        let req = format!("POST /api HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Fawn-Token: {}\r\nContent-Length: 1000000000000000\r\n\r\n", t.key);
        assert!(raw(&t, req.as_bytes()).starts_with("HTTP/1.1 401"));
        // With a session, the body limit refuses it before reading.
        let s = session(&t);
        let req = format!("POST /api HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Fawn-Token: {}\r\nX-Fawn-Session: {s}\r\nContent-Length: 1000000000000000\r\n\r\n", t.key);
        assert!(raw(&t, req.as_bytes()).starts_with("HTTP/1.1 413"));
        assert!(page_works(&t), "still serving");
        assert_eq!(t.asked.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn stalled_and_flooding_connections_do_not_freeze_it() {
        let t = start();
        // A head that never ends, and a body that never comes: other requests go on.
        let mut slow = std::net::TcpStream::connect(t.addr).unwrap();
        slow.write_all(b"POST /api HTTP/1.1\r\nContent-Length: 100000000\r\n").unwrap();
        let mut slow2 = std::net::TcpStream::connect(t.addr).unwrap();
        slow2.write_all(format!("POST /pin HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Fawn-Token: {}\r\nContent-Length: 500\r\n\r\n", t.key).as_bytes()).unwrap();
        let started = Instant::now();
        assert!(page_works(&t), "not blocked by a half-sent request");
        // Many idle connections from one address: the extra ones are closed, the server lives.
        let idle: Vec<_> = (0..40).filter_map(|_| std::net::TcpStream::connect(t.addr).ok()).collect();
        std::thread::sleep(Duration::from_millis(400));
        drop(idle);
        drop(slow);
        std::thread::sleep(Duration::from_millis(400));
        assert!(page_works(&t), "serving again once the flood is gone");
        assert!(started.elapsed() < Duration::from_secs(25), "{:?}", started.elapsed());
        drop(slow2);
    }

    #[test]
    fn odd_framing_is_refused() {
        let t = start();
        let out = raw(&t, b"POST /pin HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
        assert!(out.starts_with("HTTP/1.1 411"), "{out}");
        let long = format!("GET / HTTP/1.1\r\nX-Long: {}\r\n\r\n", "a".repeat(20_000));
        assert!(!raw(&t, long.as_bytes()).starts_with("HTTP/1.1 200"), "oversized head");
        assert!(page_works(&t));
    }

    #[test]
    fn at_the_deadline_it_stops_and_says_so() {
        let t = start_until(now() + 1);
        std::thread::sleep(Duration::from_millis(2100));
        assert_eq!(post(&t, "/pin", &t.key, "", r#"{"pin":"482913"}"#, None).0, 410);
        let deadline = Instant::now() + Duration::from_secs(3);
        while !t.events.lock().unwrap().contains(&"expired") && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(20)); }
        assert!(t.events.lock().unwrap().contains(&"expired"), "the app hears it, so phone queues pause");
        assert_eq!(t.stopped.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn after_turning_off_nothing_waiting_is_handled() {
        let t = start();
        let s = session(&t);
        t.stopper.stop();
        let act = r#"{"action":"send","body":{"key":1,"text":"x","enter":true}}"#;
        assert_ne!(post(&t, "/api", &t.key, &s, act, None).0, 200);
        assert_eq!(t.asked.load(Ordering::SeqCst), 0);
        // The port is free again right away.
        assert!(std::net::TcpListener::bind(t.addr).is_ok());
    }

    #[test]
    fn requests_without_a_key_do_not_lock_the_phone_out() {
        let t = start();
        for _ in 0..30 { post(&t, "/api", "", "", "{}", None); }
        let s = session(&t);
        assert_eq!(post(&t, "/api", &t.key, &s, r#"{"action":"state","body":{}}"#, None).0, 200);
    }

    #[test]
    fn restarting_does_not_hand_out_new_pin_guesses() {
        // Four wrong PINs before "Sign Out Phones" (or a relaunch): one more ends it.
        let t = start_with(now() + 3600, 4);
        assert_eq!(post(&t, "/pin", &t.key, "", r#"{"pin":"000000"}"#, None).0, 403);
        assert!(t.events.lock().unwrap().contains(&"locked"));
    }

    #[test]
    fn a_trickling_client_cannot_hold_a_connection() {
        use std::io::Read;
        let t = start();
        let mut c = std::net::TcpStream::connect(t.addr).unwrap();
        c.write_all(b"POST /api HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\n\r\n").unwrap();
        c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut buf = [0u8; 512];
        let n = c.read(&mut buf).unwrap();
        assert!(String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 401"));
        // One byte a second: the server still lets go within its 2-second drain.
        let started = Instant::now();
        let mut closed = false;
        for _ in 0..6 {
            std::thread::sleep(Duration::from_millis(1000));
            if c.write_all(b"x").is_err() { closed = true; break; }
            if c.read(&mut buf).map(|n| n == 0).unwrap_or(true) { closed = true; break; }
        }
        assert!(closed, "connection still held after {:?}", started.elapsed());
    }

    /// Malformed and hostile requests, sent from 16 threads at once: none may reach the app,
    /// nothing may crash, and the server must still answer afterwards.
    #[test]
    fn fuzzed_requests_never_reach_the_app() {
        use std::io::Read;
        let t = Arc::new(start());
        let mut seed: u64 = 0x5eed_f00d;
        let mut rnd = move || { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed };
        let heads = ["POST /api HTTP/1.1", "POST /pin HTTP/1.1", "GET / HTTP/1.1", "POST /api HTTP/1.0", "POST http://127.0.0.1/api HTTP/1.1",
            "POST /api%00 HTTP/1.1", "POST /%2e%2e/api HTTP/1.1", "POST /api HTTP/2", "post /api HTTP/1.1", "POST  /api HTTP/1.1", "OPTIONS /api HTTP/1.1"];
        let extras = ["Host: 127.0.0.1", "Host: evil.example", "Host: 127.0.0.1\r\nHost: evil", "X-Fawn-Token: wrong", "X-Fawn-Session: forged",
            "Content-Length: -1", "Content-Length: 99999999999999999999", "Content-Length: 5\r\nContent-Length: 50", "Content-Length: +5", "Content-Length: 0x10",
            "Transfer-Encoding: chunked", " folded: line", "X-A: \u{0}nul", "Content-Length: 3"];
        let mut cases: Vec<Vec<u8>> = vec![];
        for i in 0..2400 {
            let mut req = heads[(rnd() % heads.len() as u64) as usize].to_string();
            for _ in 0..(rnd() % 5) { req.push_str("\r\n"); req.push_str(extras[(rnd() % extras.len() as u64) as usize]); }
            if i % 3 == 0 { req.push_str(&format!("\r\nX-Fawn-Token: {}", t.key)); } // the key alone is never enough
            let ending = ["\r\n\r\n", "\n\n", "\r\n", ""][(rnd() % 4) as usize];
            let mut bytes = (req + ending).into_bytes();
            bytes.extend((0..(rnd() % 64)).map(|_| (rnd() % 256) as u8)); // random body or trailing junk
            if i % 7 == 0 { bytes.extend_from_slice(b"POST /api HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"); } // pipelined
            if i % 11 == 0 { bytes = (0..(rnd() % 300)).map(|_| (rnd() % 256) as u8).collect(); }
            cases.push(bytes);
        }
        let cases = Arc::new(cases);
        let threads: Vec<_> = (0..16).map(|n| {
            let (t, cases) = (t.clone(), cases.clone());
            std::thread::spawn(move || {
                for c in cases.iter().skip(n).step_by(16) {
                    let Ok(mut s) = std::net::TcpStream::connect(t.addr) else { continue };
                    let _ = s.set_read_timeout(Some(Duration::from_secs(6)));
                    let _ = s.write_all(c);
                    let _ = s.shutdown(std::net::Shutdown::Write);
                    let mut out = vec![];
                    let _ = s.read_to_end(&mut out);
                }
            })
        }).collect();
        for th in threads { th.join().unwrap(); }
        assert_eq!(t.asked.load(Ordering::SeqCst), 0, "a fuzzed request reached the app");
        assert!(page_works(&t), "still serving after {} hostile requests", cases.len());
        let s = session(&t);
        assert_eq!(post(&t, "/api", &t.key, &s, r#"{"action":"state","body":{}}"#, None).0, 200, "and still works for the real phone");
    }

    /// Requests racing "Turn Off": once stop() has returned (plus a moment for requests that had
    /// already passed the last check), nothing more reaches the app.
    #[test]
    fn nothing_reaches_the_app_after_turning_off() {
        let t = Arc::new(start());
        let s = session(&t);
        let run = Arc::new(AtomicBool::new(true));
        let workers: Vec<_> = (0..8).map(|_| {
            let (t, s, run) = (t.clone(), s.clone(), run.clone());
            std::thread::spawn(move || while run.load(Ordering::SeqCst) {
                let _ = ureq::post(&format!("{}/api", t.base)).timeout(Duration::from_secs(2)).set("X-Fawn-Token", &t.key).set("X-Fawn-Session", &s)
                    .send_string(r#"{"action":"state","body":{}}"#);
            })
        }).collect();
        std::thread::sleep(Duration::from_millis(400));
        assert!(t.asked.load(Ordering::SeqCst) > 0, "the race really ran");
        t.stopper.stop();
        std::thread::sleep(Duration::from_millis(100));
        let at_stop = t.asked.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(800));
        run.store(false, Ordering::SeqCst);
        for w in workers { w.join().unwrap(); }
        assert_eq!(t.asked.load(Ordering::SeqCst), at_stop, "a request reached the app after phone control turned off");
    }

    /// A flood of idle connections without the key: the server holds at most 8 from one address
    /// (one thread each), closes the rest at once, and lets go of all of them in 5 seconds.
    #[test]
    fn idle_floods_hold_a_bounded_number_of_connections() {
        let t = start();
        let flood: Vec<_> = (0..200).filter_map(|_| std::net::TcpStream::connect(t.addr).ok()).collect();
        std::thread::sleep(Duration::from_millis(500));
        let held = (t.held)();
        assert!(held <= 8, "holding {held} connections from one address");
        std::thread::sleep(Duration::from_millis(5200));
        assert_eq!((t.held)(), 0, "idle connections are dropped after the 5-second head limit");
        drop(flood);
        assert!(page_works(&t));
    }
}
