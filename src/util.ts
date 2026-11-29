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
  });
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
