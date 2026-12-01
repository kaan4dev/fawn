//! Phone control. When turned on, a tiny web server lets a paired phone see the terminals and
//! type into them. Defences, in order: it listens only on the Tailscale address (unless Wi-Fi is
//! explicitly allowed), every request needs the 256-bit pairing key, every session starts with a
//! PIN (5 wrong PINs turn phone control off), sessions and the whole feature expire, other web
//! sites are refused by Host, and only a fixed set of actions exists. Every action is reported
//! to the webview, which logs it and notifies the Mac.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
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
    server: Arc<tiny_http::Server>,
    token: String,
    awake: Option<std::process::Child>,
    address: String,
    via: &'static str,
    until: u64,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(c) = self.awake.as_mut() { let _ = c.kill(); let _ = c.wait(); }
        self.server.unblock();
    }
}

#[derive(Serialize, Clone)]
struct Ask { id: u64, action: String, body: String }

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
pub struct StartOpts { keep_awake: bool, wifi: bool, until: u64 }

fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

fn random_token() -> String {
    let mut buf = [0u8; 32];
    // Never fall back to predictable bytes: without randomness there is no phone control.
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).expect("no system randomness");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Compare without leaking how many leading characters matched.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// This Mac's Tailscale address (100.64.0.0/10 on a tunnel interface), if Tailscale is running.
pub fn tailscale_ip() -> Option<String> {
    let out = std::process::Command::new("/sbin/ifconfig").output().ok()?;
    parse_tailscale(&String::from_utf8_lossy(&out.stdout))
}

/// Only addresses on a tunnel interface (utun*) count: some Wi-Fi networks also hand out
/// 100.64.0.0/10 addresses, and those must never be mistaken for Tailscale.
pub fn parse_tailscale(ifconfig: &str) -> Option<String> {
    let mut iface = "";
    for line in ifconfig.lines() {
        if !line.starts_with(char::is_whitespace) { iface = line.split(':').next().unwrap_or(""); continue; }
        if !iface.starts_with("utun") { continue; }
        let Some(ip) = line.trim().strip_prefix("inet ").and_then(|r| r.split_whitespace().next()) else { continue };
        let p: Vec<u8> = ip.split('.').filter_map(|x| x.parse().ok()).collect();
        if p.len() == 4 && p[0] == 100 && (64..128).contains(&p[1]) { return Some(ip.to_string()); }
    }
    None
}

fn lan_ip() -> Option<String> {
    for iface in ["en0", "en1", "en2"] {
        if let Ok(o) = std::process::Command::new("/usr/sbin/ipconfig").args(["getifaddr", iface]).output() {
            let ip = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if !ip.is_empty() { return Some(ip); }
        }
    }
    None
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

pub struct Session { created: Instant, used: Instant }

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
        let live = self.sessions.get(session).is_some_and(|s| s.created.elapsed() < Duration::from_secs(SESSION_HOURS * 3600) && s.used.elapsed() < Duration::from_secs(IDLE_MINUTES * 60));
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

/// Turn phone control on. Needs a PIN; listens on Tailscale only unless `wifi` is allowed.
#[tauri::command]
pub fn remote_start(app: AppHandle, state: State<'_, Remote>, opts: StartOpts) -> Result<Info, String> {
    remote_stop(state.clone());
    if stored_pin().is_none() { return Err("Set a 6-digit PIN first.".into()); }
    // Always a deadline, at most 24 hours ahead.
    if opts.until <= now() || opts.until > now() + 24 * 3600 + 120 { return Err("Choose how long phone control should stay on (up to 24 hours).".into()); }
    let (address, via) = match (tailscale_ip(), opts.wifi) {
        (Some(ip), _) => (ip, "tailscale"),
        (None, true) => (lan_ip().ok_or("This Mac is not on a network.")?, "wifi"),
        (None, false) => return Err("Tailscale is not running on this Mac. Start Tailscale, or allow Wi-Fi in Settings.".into()),
    };
    // Bind to that one address only: other networks this Mac is on cannot even connect.
    let server = Arc::new(tiny_http::Server::http((address.as_str(), PORT)).map_err(|e| format!("Could not open port {PORT}: {e}"))?);
    let token = pairing_token();
    let awake = opts.keep_awake.then(|| std::process::Command::new("/usr/bin/caffeinate")
        .args(["-i", "-s", "-w", &std::process::id().to_string()]).spawn().ok()).flatten();
    *state.inner.lock().unwrap() = Some(Running { server: server.clone(), token: token.clone(), awake, address, via, until: opts.until });
    let generation = state.generation.load(Ordering::SeqCst);
    let hooks = app_hooks(app.clone(), state.pending.clone());
    let pin = stored_pin();
    let bound = state.inner.lock().unwrap().as_ref().map(|r| r.address.clone()).unwrap_or_default();
    let until = opts.until;
    std::thread::spawn(move || serve(server, token, bound, until, pin, hooks));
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
pub fn remote_reset(app: AppHandle, state: State<'_, Remote>) -> Result<Info, String> {
    let _ = security_framework::passwords::delete_generic_password(KEYCHAIN, "phone-pairing");
    let running = state.inner.lock().unwrap().as_ref().map(|r| StartOpts { keep_awake: r.awake.is_some(), wifi: r.via == "wifi", until: r.until });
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
pub type PhotoHook = Box<dyn Fn(&serde_json::Value) -> Result<String, String> + Send>;

/// What the server needs from the app; swapped for fakes in the attack tests.
pub struct Hooks {
    pub event: Box<dyn Fn(&'static str, String) + Send>,
    /// Relay an allowed action to the webview and wait for its answer.
    pub ask: Box<dyn Fn(String, String) -> (u16, String) + Send>,
    pub photo: PhotoHook,
    /// Turn phone control off (after too many wrong PINs).
    pub stop: Box<dyn Fn() + Send>,
}

fn header(req: &tiny_http::Request, name: &'static str) -> String {
    req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string()).unwrap_or_default()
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
            let _ = a2.emit("remote-request", Ask { id, action, body });
            let answer = rx.recv_timeout(Duration::from_secs(5)).unwrap_or((504, r#"{"error":"Fawn did not answer."}"#.into()));
            pending.lock().unwrap().remove(&id);
            answer
        }),
        photo: Box::new(move |body| save_photo(&a3, body)),
        stop: Box::new(move || { use tauri::Manager; remote_stop(a4.state::<Remote>()); }),
    }
}

pub fn serve(server: Arc<tiny_http::Server>, token: String, host: String, until: u64, pin: Option<(String, String)>, hooks: Hooks) {
    // Counted for the server's whole life: a correct PIN does not reset it.
    let mut pin_failures = 0u32;
    let mut shield = Shield { token, host, sessions: HashMap::new(), failures: HashMap::new() };
    let event = |kind: &'static str, detail: String| (hooks.event)(kind, detail);
    for mut req in server.incoming_requests() {
        let json = |status: u16, body: String| tiny_http::Response::from_string(body).with_status_code(status)
            .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap())
            .with_header("Cache-Control: no-store".parse::<tiny_http::Header>().unwrap());
        if now() >= until {
            let _ = req.respond(json(410, r#"{"error":"Phone control has turned off on the Mac."}"#.into()));
            (hooks.stop)();
            break;
        }
        let ip = req.remote_addr().map(|a| a.ip()).unwrap_or(std::net::IpAddr::from([0, 0, 0, 0]));
        let method = req.method().as_str().to_string();
        let gate = shield.decide(ip, &header(&req, "Host"), req.url(), &method, &header(&req, "X-Fawn-Token"), &header(&req, "X-Fawn-Session"));
        match gate {
            Gate::Forbidden => { let _ = req.respond(json(403, "{}".into())); continue; }
            Gate::LockedOut => { let _ = req.respond(json(429, r#"{"error":"Too many attempts. Wait a minute."}"#.into())); continue; }
            Gate::Unauthorized => {
                if shield.failed(ip) { event("rejected", format!("Refused a request without the pairing key from {ip}.")); }
                let _ = req.respond(json(401, r#"{"error":"Pair again: scan the code in Fawn's Settings."}"#.into()));
                continue;
            }
            // Answer before reading any body: nothing more happens without a PIN session.
            Gate::NeedPin => { let _ = req.respond(json(401, r#"{"error":"Enter your PIN.","pin":true}"#.into())); continue; }
            Gate::Page => {
                let _ = req.respond(tiny_http::Response::from_string(PAGE)
                    .with_header("Content-Type: text/html; charset=utf-8".parse::<tiny_http::Header>().unwrap())
                    .with_header("Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'".parse::<tiny_http::Header>().unwrap())
                    .with_header("X-Frame-Options: DENY".parse::<tiny_http::Header>().unwrap())
                    .with_header("Referrer-Policy: no-referrer".parse::<tiny_http::Header>().unwrap()));
                continue;
            }
            _ => {}
        }
        let mut raw = String::new();
        let limit = if gate == Gate::Pin { 1024 } else { 16 * 1024 * 1024 };
        if req.as_reader().take(limit).read_to_string(&mut raw).is_err() { let _ = req.respond(json(400, "{}".into())); continue; }
        if gate == Gate::Pin {
            let entered = serde_json::from_str::<serde_json::Value>(&raw).ok().and_then(|v| v["pin"].as_str().map(str::to_string)).unwrap_or_default();
            let ok = pin.as_ref().is_some_and(|(salt, hash)| valid_pin(&entered) && same(&pin_hash(salt, &entered), hash));
            if ok {
                let session = random_token();
                shield.sessions.retain(|_, s| s.created.elapsed() < Duration::from_secs(SESSION_HOURS * 3600));
                shield.sessions.insert(session.clone(), Session { created: Instant::now(), used: Instant::now() });
                event("paired", "A phone unlocked phone control with the PIN.".into());
                let _ = req.respond(json(200, serde_json::json!({ "session": session }).to_string()));
            } else {
                pin_failures += 1;
                let left = MAX_PIN_FAILURES.saturating_sub(pin_failures);
                event("pin-failed", format!("Wrong PIN entered on a phone ({pin_failures} of {MAX_PIN_FAILURES})."));
                if left == 0 {
                    // Shut the door first, then tell the phone: nothing can slip in between.
                    (hooks.stop)();
                    event("locked", "Phone control turned off after 5 wrong PINs. Turn it on again in Settings when you are sure it was you.".into());
                    let _ = req.respond(json(403, r#"{"error":"Too many wrong PINs. Phone control is now off on the Mac."}"#.into()));
                    break;
                }
                let _ = req.respond(json(401, serde_json::json!({ "error": format!("Wrong PIN. {left} tries left before phone control turns off."), "pin": true }).to_string()));
            }
            continue;
        }
        if let Some(s) = shield.sessions.get_mut(&header(&req, "X-Fawn-Session")) { s.used = Instant::now(); }

        let Ok(mut parsed) = serde_json::from_str::<Req>(&raw) else { let _ = req.respond(json(400, "{}".into())); continue; };
        const ALLOWED: &[&str] = &["state", "tail", "send", "key", "command", "agent", "choose", "queue", "queue-add", "queue-start", "queue-pause", "photo"];
        if !ALLOWED.contains(&parsed.action.as_str()) { let _ = req.respond(json(400, "{}".into())); continue; }
        if parsed.action == "photo" {
            match (hooks.photo)(&parsed.body) {
                Ok(path) => { parsed.action = "attach".into(); parsed.body = serde_json::json!({ "key": parsed.body.get("key"), "path": path }); }
                Err(e) => { let _ = req.respond(json(400, serde_json::json!({ "error": e }).to_string())); continue; }
            }
        }
        let (status, body) = (hooks.ask)(parsed.action, parsed.body.to_string());
        let _ = req.respond(json(status, body));
    }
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
        s.sessions.insert("good".into(), Session { created: Instant::now(), used: Instant::now() });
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
        let long_ago = Instant::now() - Duration::from_secs(SESSION_HOURS * 3600 + 1);
        s.sessions.insert("old".into(), Session { created: long_ago, used: Instant::now() });
        assert_eq!(s.decide(IP, h, "/api", "POST", &key, "old"), Gate::NeedPin, "12 hours after the PIN");
        s.sessions.insert("idle".into(), Session { created: Instant::now(), used: Instant::now() - Duration::from_secs(IDLE_MINUTES * 60 + 1) });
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
        assert_eq!(parse_tailscale(ifc).as_deref(), Some("100.101.7.12"));
        assert_eq!(parse_tailscale("utun1: flags\n\tinet 100.20.0.1 netmask"), None, "outside 100.64.0.0/10");
        assert_eq!(parse_tailscale("en0: flags\n\tinet 100.72.4.9 netmask 0xffff0000\n"), None, "carrier-grade NAT on Wi-Fi is not Tailscale");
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

    struct Target { base: String, key: String, asked: Arc<AtomicUsize>, events: Arc<Mutex<Vec<&'static str>>>, stopped: Arc<AtomicUsize> }

    fn start() -> Target {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let base = format!("http://{}", server.server_addr().to_ip().unwrap());
        let key = random_token();
        let salt = "testsalt".to_string();
        let pin = Some((salt.clone(), pin_hash(&salt, "482913")));
        let asked = Arc::new(AtomicUsize::new(0));
        let events = Arc::new(Mutex::new(vec![]));
        let stopped = Arc::new(AtomicUsize::new(0));
        let (a, e, st) = (asked.clone(), events.clone(), stopped.clone());
        let srv = server.clone();
        let hooks = Hooks {
            event: Box::new(move |k, _| e.lock().unwrap().push(k)),
            ask: Box::new(move |_, _| { a.fetch_add(1, Ordering::SeqCst); (200, "{}".into()) }),
            photo: Box::new(|_| Err("no photos in tests".into())),
            stop: Box::new(move || { st.fetch_add(1, Ordering::SeqCst); srv.unblock(); }),
        };
        let k = key.clone();
        std::thread::spawn(move || serve(server, k, "127.0.0.1".into(), now() + 3600, pin, hooks));
        Target { base, key, asked, events, stopped }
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
}
