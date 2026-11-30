//! Phone control. When turned on, a tiny web server on this Mac lets a phone on the same
//! network see the terminals and type into them. Every request needs the pairing token.
//! The webview answers the requests (it knows the terminals); this file only guards and relays.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

pub const PORT: u16 = 47110;
const PAGE: &str = include_str!("phone.html");

/// Requests waiting for the webview's answer, by id.
type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<(u16, String)>>>>;

#[derive(Default)]
pub struct Remote {
    inner: Mutex<Option<Running>>,
    pending: Pending,
}

struct Running {
    server: Arc<tiny_http::Server>,
    token: String,
    /// `caffeinate` keeping the Mac awake while phone control is on, if asked.
    awake: Option<std::process::Child>,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(c) = self.awake.as_mut() { let _ = c.kill(); let _ = c.wait(); }
    }
}

#[derive(Serialize, Clone)]
struct Ask { id: u64, action: String, body: String }

#[derive(Serialize)]
pub struct Info {
    on: bool,
    /// Link for the QR code: Tailscale when available (works from anywhere), else this Wi-Fi.
    url: Option<String>,
    qr: Option<String>,
    /// "tailscale" or "wifi": which network the link uses.
    via: Option<&'static str>,
    lan_url: Option<String>,
    awake: bool,
}

fn random_token() -> String {
    let mut buf = [0u8; 32];
    let _ = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf));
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

pub fn parse_tailscale(ifconfig: &str) -> Option<String> {
    ifconfig.lines().filter_map(|l| l.trim().strip_prefix("inet ")).filter_map(|rest| rest.split_whitespace().next())
        .find(|ip| {
            let p: Vec<u8> = ip.split('.').filter_map(|x| x.parse().ok()).collect();
            p.len() == 4 && p[0] == 100 && (64..128).contains(&p[1])
        })
        .map(str::to_string)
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

#[tauri::command]
pub fn remote_info(state: State<'_, Remote>) -> Info {
    let guard = state.inner.lock().unwrap();
    match guard.as_ref() {
        Some(r) => {
            let lan_url = lan_ip().map(|ip| format!("http://{ip}:{PORT}/#{}", r.token));
            let ts = tailscale_ip().map(|ip| format!("http://{ip}:{PORT}/#{}", r.token));
            let via = if ts.is_some() { Some("tailscale") } else if lan_url.is_some() { Some("wifi") } else { None };
            let url = ts.or_else(|| lan_url.clone());
            let qr = url.as_deref().and_then(qr_svg);
            Info { on: true, url, qr, via, lan_url, awake: r.awake.is_some() }
        }
        None => Info { on: false, url: None, qr: None, via: None, lan_url: None, awake: false },
    }
}

#[tauri::command]
pub fn remote_stop(state: State<'_, Remote>) {
    if let Some(r) = state.inner.lock().unwrap().take() {
        r.server.unblock();
    }
}

/// Turn phone control on with a fresh pairing token (any earlier link stops working).
#[tauri::command]
pub fn remote_start(app: AppHandle, state: State<'_, Remote>, keep_awake: Option<bool>) -> Result<Info, String> {
    remote_stop(state.clone());
    let server = Arc::new(tiny_http::Server::http(("0.0.0.0", PORT)).map_err(|e| format!("Could not open port {PORT}: {e}"))?);
    // The pairing survives restarts (kept in the Keychain) until the user resets it.
    let token = match security_framework::passwords::get_generic_password("Fawn", "phone-pairing") {
        Ok(t) if t.len() == 64 => String::from_utf8(t).unwrap_or_else(|_| random_token()),
        _ => {
            let t = random_token();
            let _ = security_framework::passwords::set_generic_password("Fawn", "phone-pairing", t.as_bytes());
            t
        }
    };
    // -i: no idle sleep; -s: no system sleep on power. Ends with Fawn (-w its pid).
    let awake = keep_awake.unwrap_or(false).then(|| std::process::Command::new("/usr/bin/caffeinate")
        .args(["-i", "-s", "-w", &std::process::id().to_string()]).spawn().ok()).flatten();
    *state.inner.lock().unwrap() = Some(Running { server: server.clone(), token: token.clone(), awake });
    let pending = state.pending.clone();
    std::thread::spawn(move || serve(app, server, token, pending));
    Ok(remote_info(state))
}

/// Forget the pairing: phones paired before stop working. Restarts with a new link if on.
#[tauri::command]
pub fn remote_reset(app: AppHandle, state: State<'_, Remote>) -> Result<Info, String> {
    let _ = security_framework::passwords::delete_generic_password("Fawn", "phone-pairing");
    let was_on = state.inner.lock().unwrap().is_some();
    let awake = state.inner.lock().unwrap().as_ref().is_some_and(|r| r.awake.is_some());
    if was_on { remote_start(app, state, Some(awake)) } else { Ok(remote_info(state)) }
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

fn serve(app: AppHandle, server: Arc<tiny_http::Server>, token: String, pending: Pending) {
    let mut next_id = 1u64;
    let mut failures: Vec<Instant> = vec![];
    for mut req in server.incoming_requests() {
        let json = |status: u16, body: String| tiny_http::Response::from_string(body).with_status_code(status)
            .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap())
            .with_header("Cache-Control: no-store".parse::<tiny_http::Header>().unwrap());
        let host = req.headers().iter().find(|h| h.field.equiv("Host")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
        if !host_ok(&host) { let _ = req.respond(json(403, "{}".into())); continue; }
        if req.url() == "/" || req.url().starts_with("/#") || req.url().starts_with("/?") {
            let _ = req.respond(tiny_http::Response::from_string(PAGE)
                .with_header("Content-Type: text/html; charset=utf-8".parse::<tiny_http::Header>().unwrap())
                .with_header("Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'".parse::<tiny_http::Header>().unwrap())
                .with_header("Referrer-Policy: no-referrer".parse::<tiny_http::Header>().unwrap()));
            continue;
        }
        // Lock out guessing: more than 20 bad tokens a minute stops answering for a minute.
        failures.retain(|t| t.elapsed() < Duration::from_secs(60));
        if failures.len() > 20 { let _ = req.respond(json(429, "{}".into())); continue; }
        let auth = req.headers().iter().find(|h| h.field.equiv("X-Fawn-Token")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
        if req.url() != "/api" || req.method() != &tiny_http::Method::Post || !same(&auth, &token) {
            failures.push(Instant::now());
            let _ = req.respond(json(401, r#"{"error":"Pair again: scan the code in Fawn's Settings."}"#.into()));
            continue;
        }
        // Paired phones only from here on; photos may be a few megabytes.
        let mut raw = String::new();
        if req.as_reader().take(16 * 1024 * 1024).read_to_string(&mut raw).is_err() { let _ = req.respond(json(400, "{}".into())); continue; }
        let Ok(mut parsed) = serde_json::from_str::<Req>(&raw) else { let _ = req.respond(json(400, "{}".into())); continue; };
        const ALLOWED: &[&str] = &["state", "tail", "send", "key", "command", "agent", "choose", "queue", "queue-add", "queue-start", "queue-pause", "photo"];
        if !ALLOWED.contains(&parsed.action.as_str()) { let _ = req.respond(json(400, "{}".into())); continue; }
        // A photo is saved here, and the webview is only asked to type its path.
        if parsed.action == "photo" {
            match save_photo(&app, &parsed.body) {
                Ok(path) => { parsed.action = "attach".into(); parsed.body = serde_json::json!({ "key": parsed.body.get("key"), "path": path }); }
                Err(e) => { let _ = req.respond(json(400, serde_json::json!({ "error": e }).to_string())); continue; }
            }
        }
        let id = next_id; next_id += 1;
        let (tx, rx) = mpsc::channel();
        pending.lock().unwrap().insert(id, tx);
        let _ = app.emit("remote-request", Ask { id, action: parsed.action, body: parsed.body.to_string() });
        let (status, body) = rx.recv_timeout(Duration::from_secs(5)).unwrap_or((504, r#"{"error":"Fawn did not answer."}"#.into()));
        pending.lock().unwrap().remove(&id);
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
    let path = dir.join(format!("phone-{stamp}.{ext}"));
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
        assert_eq!(parse_tailscale("\tinet 100.20.0.1 netmask"), None, "outside 100.64.0.0/10");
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
