//! Web pages in the preview. Many apps forbid being shown inside another page
//! (`X-Frame-Options`, CSP `frame-ancestors`), which leaves the preview's frame blank. Fawn asks
//! first, says why, and can open the page in a window of its own instead, where that rule does
//! not apply. That window has no access to Fawn: no capability names it, so it cannot call any
//! command.
use std::time::Duration;

fn web_url(url: &str) -> Result<tauri::Url, String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) || url.chars().any(|c| c.is_control() || c == ' ') {
        return Err("Only web addresses can be opened.".into());
    }
    url.parse().map_err(|_| "That address is not valid.".to_string())
}

/// Why a page cannot be shown in a frame, or None when it can (or the check failed: then the
/// frame simply tries).
pub fn frame_refusal(xfo: Option<&str>, csp: Option<&str>) -> Option<&'static str> {
    if let Some(x) = xfo {
        let x = x.trim().to_ascii_lowercase();
        if x == "deny" || x == "sameorigin" { return Some("x-frame-options"); }
    }
    let csp = csp?.to_ascii_lowercase();
    let fa = csp.split(';').map(str::trim).find_map(|d| d.strip_prefix("frame-ancestors"))?;
    // Fawn's own page is not the app's origin, so only `*` lets it in.
    if fa.split_whitespace().any(|s| s == "*") { None } else { Some("frame-ancestors") }
}

#[tauri::command]
pub async fn frame_check(url: String) -> Option<&'static str> {
    web_url(&url).ok()?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).redirects(5).build();
        let r = match agent.get(&url).call() {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(_) => return None,
        };
        frame_refusal(r.header("x-frame-options"), r.header("content-security-policy"))
    })
    .await
    .ok()
    .flatten()
}

/// The page in a window of its own: a normal browser view, logins and cookies included.
#[tauri::command]
pub async fn open_web_window(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = web_url(&url)?;
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let label = format!("web-{}", N.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
    let title = parsed.host_str().map(|h| match parsed.port() { Some(p) => format!("{h}:{p}"), None => h.to_string() }).unwrap_or_default();
    tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(parsed))
        .title(title)
        .inner_size(1180.0, 820.0)
        .min_inner_size(400.0, 300.0)
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refusals() {
        assert_eq!(frame_refusal(Some("DENY"), None), Some("x-frame-options"));
        assert_eq!(frame_refusal(Some("SAMEORIGIN"), None), Some("x-frame-options"));
        assert_eq!(frame_refusal(None, Some("default-src 'self'; frame-ancestors 'none'")), Some("frame-ancestors"));
        assert_eq!(frame_refusal(None, Some("frame-ancestors 'self' https://a.com")), Some("frame-ancestors"));
        assert_eq!(frame_refusal(None, Some("frame-ancestors *")), None);
        assert_eq!(frame_refusal(None, Some("default-src 'self'")), None);
        assert_eq!(frame_refusal(None, None), None);
        assert!(web_url("file:///etc/passwd").is_err() && web_url("javascript:alert(1)").is_err());
    }
}
