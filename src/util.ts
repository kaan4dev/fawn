/** Small helpers shared by modules that must not pull each other in. */

export function humanSize(n: number): string {
  if (n < 1024) return n + " B";
  const u = ["KB", "MB", "GB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + " " + u[i];
}

/**
 * The only way untrusted HTML enters the page. Beyond DOMPurify's defaults it drops forms,
 * buttons and styles, which could navigate the app away or paint fake UI over it.
 */
export async function safeHtml(html: string): Promise<string> {
  const DOMPurify = (await import("dompurify")).default;
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed", "area", "base", "meta", "link"],
    FORBID_ATTR: ["style", "action", "formaction", "srcdoc"],
    // An id or name like "remote-box" must not shadow the app's own elements.
    SANITIZE_NAMED_PROPS: true,
  });
}

/** File types that run something when opened (scripts, apps, installers, web shortcuts). */
export const RUNS_WHEN_OPENED = /\.(command|terminal|tool|sh|zsh|bash|csh|ksh|fish|py|rb|pl|app|workflow|action|fileloc|webloc|inetloc|url|scpt|scptd|applescript|pkg|mpkg|jar|prefpane|kext|osax|mobileconfig|dmg|shortcut)\/?$/i;

/** Open with the default macOS app, asking first for anything that would run instead of show. */
export async function openExternal(path: string) {
  const { invoke } = await import("@tauri-apps/api/core");
  if (RUNS_WHEN_OPENED.test(path)) {
    const { ask } = await import("@tauri-apps/plugin-dialog");
    const name = path.split("/").pop();
    if (!(await ask(`“${name}” runs something when it opens (a script, app, installer or web shortcut). Files from a cloned repository open without macOS's usual warning. Only open it if you trust where it came from.`, { title: "Open this file?", okLabel: "Open", cancelLabel: "Cancel", kind: "warning" }))) return;
  }
  await invoke("open_external", { path }).catch(() => {});
}

/** Links inside previews never navigate the app; web links go to the browser on ⌘-click. */
export function neuterLinks(root: ParentNode, openUrl: (url: string) => void) {
  root.querySelectorAll("a").forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    if (!/^https?:/i.test(href)) a.removeAttribute("href");
    a.addEventListener("click", (e) => {
      e.preventDefault();
      if (/^https?:/i.test(href) && (e.metaKey || e.ctrlKey)) openUrl(href);
    });
  });
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/**
 * Write a file from one of Fawn's editors. The preview follows files changed by others;
 * these events tell it this write is Fawn's own, so it does not reload under the user.
 */
export async function writeOwn(path: string, data: Uint8Array): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  window.dispatchEvent(new CustomEvent("fawn:writing", { detail: path }));
  try { return await invoke<string>("write_bytes", data, { headers: { "x-path": encodeURIComponent(path) } }); }
  finally { window.dispatchEvent(new CustomEvent("fawn:wrote", { detail: path })); }
}
