//! A deliberately small HTTP/1.1 server for phone control, with every limit explicit:
//! - at most 32 connections at once, 8 per address; more are closed at once;
//! - the request head must arrive within 5 seconds and fit in 8 KB;
//! - a body is read only when the caller asks for it (after the pairing key and PIN checks),
//!   only if its declared length fits the caller's limit, and within 2 minutes;
//! - an unread body is never buffered: at most 64 KB is discarded, off the serving thread,
//!   so the client still sees the answer; then the connection closes (no keep-alive);
//! - chunked bodies are refused; accept errors (out of file descriptors) never end the server.
//!
//! Requests are handed to the server over a bounded queue; when it is full, 503.
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, Shutdown, TcpListener, TcpStream};
#[cfg(test)]
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const MAX_CONNECTIONS: usize = 32;
const MAX_PER_ADDRESS: usize = 8;
const MAX_HEAD: usize = 8 * 1024;
const HEAD_TIME: Duration = Duration::from_secs(5);
/// Bodies are read only for requests with the key (and, for /api, a PIN session), each on its own
/// thread, so a long limit costs nothing: a 12 MB photo over a slow mobile network needs it.
const BODY_TIME: Duration = Duration::from_secs(120);
const QUEUE: usize = 16;

#[derive(Default)]
struct Counts { total: usize, per: HashMap<IpAddr, usize> }

/// Holds a connection's place in the limits until the connection is gone.
struct Slot { ip: IpAddr, counts: Arc<Mutex<Counts>> }
impl Drop for Slot {
    fn drop(&mut self) {
        let mut c = self.counts.lock().unwrap();
        c.total = c.total.saturating_sub(1);
        if let Some(n) = c.per.get_mut(&self.ip) { *n -= 1; if *n == 0 { c.per.remove(&self.ip); } }
    }
}

pub struct Request {
    pub ip: IpAddr,
    pub method: String,
    pub url: String,
    headers: Vec<(String, String)>,
    length: u64,
    /// Body bytes that arrived together with the head.
    early: Vec<u8>,
    stream: TcpStream,
    slot: Slot,
    read: bool,
}

impl Request {
    pub fn header(&self, name: &str) -> &str {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map_or("", |(_, v)| v.as_str())
    }

    /// The body, if its declared length is at most `limit` and it arrives in time.
    pub fn body(&mut self, limit: usize) -> Option<Vec<u8>> {
        if self.length > limit as u64 { return None; }
        let len = self.length as usize;
        let mut buf = std::mem::take(&mut self.early);
        buf.truncate(len);
        let start = Instant::now();
        while buf.len() < len {
            let left = BODY_TIME.checked_sub(start.elapsed())?;
            self.stream.set_read_timeout(Some(left.min(Duration::from_secs(15)))).ok()?;
            let mut chunk = [0u8; 16 * 1024];
            let want = (len - buf.len()).min(chunk.len());
            match self.stream.read(&mut chunk[..want]) { Ok(0) | Err(_) => return None, Ok(n) => buf.extend_from_slice(&chunk[..n]) }
        }
        self.read = true;
        Some(buf)
    }

    /// Answer and close. Never blocks the caller on a slow or hostile client for long.
    pub fn respond(self, status: u16, content_type: &str, extra: &[(&str, &str)], body: &[u8]) {
        let Request { mut stream, slot, read, length, early, .. } = self;
        let mut head = format!("HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n", reason(status), body.len());
        for (k, v) in extra { head.push_str(&format!("{k}: {v}\r\n")); }
        head.push_str("\r\n");
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        let ok = stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body)).and_then(|_| stream.flush()).is_ok();
        let unread = if read { 0 } else { length.saturating_sub(early.len() as u64) };
        if !ok || unread == 0 { let _ = stream.shutdown(Shutdown::Both); return; }
        // Closing with unread data resets the connection and can swallow the answer; discard
        // a little in the background (fixed buffer, bounded time), then close.
        std::thread::spawn(move || {
            let _slot = slot;
            let _ = stream.shutdown(Shutdown::Write);
            let end = Instant::now() + Duration::from_secs(2);
            let mut sink = [0u8; 8 * 1024];
            let mut left = unread.min(64 * 1024);
            while left > 0 {
                // Two seconds in total, however slowly the client trickles bytes.
                let Some(t) = end.checked_duration_since(Instant::now()).filter(|t| !t.is_zero()) else { break };
                if stream.set_read_timeout(Some(t)).is_err() { break; }
                match stream.read(&mut sink) { Ok(0) | Err(_) => break, Ok(n) => left = left.saturating_sub(n as u64) }
            }
        });
    }
}

fn reason(status: u16) -> &'static str {
    match status { 200 => "OK", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found", 410 => "Gone", 411 => "Length Required", 413 => "Payload Too Large", 429 => "Too Many Requests", 503 => "Service Unavailable", 504 => "Gateway Timeout", _ => "Error" }
}

/// Parse a request head ("POST /api HTTP/1.1", headers). None when malformed.
type Head = (String, String, Vec<(String, String)>);

fn parse_head(head: &str) -> Option<Head> {
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, url, version) = (first.next()?, first.next()?, first.next()?);
    if first.next().is_some() || !version.starts_with("HTTP/1.") || method.is_empty() || !url.starts_with('/') { return None; }
    let mut headers = vec![];
    for l in lines {
        if l.is_empty() { continue; }
        let (k, v) = l.split_once(':')?;
        if k.is_empty() || k.contains(' ') { return None; }
        headers.push((k.to_string(), v.trim().to_string()));
        if headers.len() > 64 { return None; }
    }
    Some((method.to_string(), url.to_string(), headers))
}

fn read_head(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let start = Instant::now();
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8(buf[..end].to_vec()).ok()?;
            return Some((head, buf[end + 4..].to_vec()));
        }
        if buf.len() > MAX_HEAD { return None; }
        let left = HEAD_TIME.checked_sub(start.elapsed())?;
        stream.set_read_timeout(Some(left)).ok()?;
        match stream.read(&mut chunk) { Ok(0) | Err(_) => return None, Ok(n) => buf.extend_from_slice(&chunk[..n]) }
    }
}

fn plain(mut stream: TcpStream, status: u16) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let _ = stream.write_all(format!("HTTP/1.1 {status} {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", reason(status)).as_bytes());
    let _ = stream.shutdown(Shutdown::Both);
}

fn handle(mut stream: TcpStream, slot: Slot, tx: SyncSender<Request>) {
    let Some((head, early)) = read_head(&mut stream) else { return };
    let Some((method, url, headers)) = parse_head(&head) else { return plain(stream, 400) };
    let find = |n: &str| headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(n)).map(|(_, v)| v.clone());
    if find("Transfer-Encoding").is_some() { return plain(stream, 411); }
    let length = match find("Content-Length") { None => 0, Some(v) => match v.parse::<u64>() { Ok(n) => n, Err(_) => return plain(stream, 400) } };
    let req = Request { ip: slot.ip, method, url, headers, length, early, stream, slot, read: false };
    match tx.try_send(req) {
        Ok(()) => {}
        Err(TrySendError::Full(r) | TrySendError::Disconnected(r)) => r.respond(503, "application/json", &[], br#"{"error":"Busy. Try again."}"#),
    }
}

/// Stops the server: no request is handed out after `stop()` returns.
pub struct Stopper { alive: Arc<AtomicBool>, accept: Mutex<Option<JoinHandle<()>>> }

impl Stopper {
    pub fn alive(&self) -> Arc<AtomicBool> { self.alive.clone() }
    pub fn stop(&self) {
        if !self.alive.swap(false, Ordering::SeqCst) { return; }
        // The accept loop notices within 150 ms and lets go of the port; wait for it.
        if let Some(h) = self.accept.lock().unwrap().take() { let _ = h.join(); }
    }
}
impl Drop for Stopper { fn drop(&mut self) { self.stop(); } }

pub struct Server { pub rx: Receiver<Request>, pub stopper: Arc<Stopper>, #[cfg(test)] addr: SocketAddr, #[cfg(test)] counts: Arc<Mutex<Counts>> }

impl Server {
    pub fn bind(addr: &str, port: u16) -> std::io::Result<Server> {
        let listener = TcpListener::bind((addr, port))?;
        #[cfg(test)]
        let local = listener.local_addr()?;
        let alive = Arc::new(AtomicBool::new(true));
        let (tx, rx) = sync_channel::<Request>(QUEUE);
        let counts = Arc::new(Mutex::new(Counts::default()));
        #[cfg(test)]
        let counted = counts.clone();
        let a = alive.clone();
        // Non-blocking accept, checked a few times a second: stopping never depends on being
        // able to connect to ourselves (the address may be gone when Tailscale stops).
        listener.set_nonblocking(true)?;
        let accept = std::thread::spawn(move || {
            while a.load(Ordering::SeqCst) {
                let stream = match listener.accept() {
                    Ok((s, _)) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => { std::thread::sleep(Duration::from_millis(150)); continue; }
                    Err(_) => { std::thread::sleep(Duration::from_millis(250)); continue; } // e.g. out of file descriptors
                };
                if stream.set_nonblocking(false).is_err() { continue; }
                let Ok(peer) = stream.peer_addr() else { continue };
                let ip = peer.ip();
                {
                    let mut c = counts.lock().unwrap();
                    if c.total >= MAX_CONNECTIONS || c.per.get(&ip).copied().unwrap_or(0) >= MAX_PER_ADDRESS { continue; } // dropped: closed
                    c.total += 1;
                    *c.per.entry(ip).or_default() += 1;
                }
                let slot = Slot { ip, counts: counts.clone() };
                let tx = tx.clone();
                std::thread::spawn(move || handle(stream, slot, tx));
            }
        });
        Ok(Server { rx, stopper: Arc::new(Stopper { alive, accept: Mutex::new(Some(accept)) }), #[cfg(test)] addr: local, #[cfg(test)] counts: counted })
    }

    #[cfg(test)]
    pub fn local_addr(&self) -> SocketAddr { self.addr }
    /// Connections the server holds right now (each has at most one thread).
    #[cfg(test)]
    pub fn held(&self) -> Arc<dyn Fn() -> usize + Send + Sync> { let c = self.counts.clone(); Arc::new(move || c.lock().unwrap().total) }
}

#[cfg(test)]
mod tests {
    use super::parse_head;

    #[test]
    fn heads_parse_strictly() {
        let (m, u, h) = parse_head("POST /api HTTP/1.1\r\nHost: 100.1.2.3:47110\r\nX-Fawn-Token: abc").unwrap();
        assert_eq!((m.as_str(), u.as_str()), ("POST", "/api"));
        assert_eq!(h[1], ("X-Fawn-Token".to_string(), "abc".to_string()));
        assert!(parse_head("GET http://evil/ HTTP/1.1").is_none(), "absolute URLs are refused");
        assert!(parse_head("GET / HTTP/2").is_none());
        assert!(parse_head("GET / HTTP/1.1 extra").is_none());
        assert!(parse_head("GET / HTTP/1.1\r\nno colon").is_none());
        assert!(parse_head("GET / HTTP/1.1\r\nBad Name: x").is_none());
    }
}
