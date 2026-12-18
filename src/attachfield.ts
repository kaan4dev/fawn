import { invoke } from "@tauri-apps/api/core";
import { quotePath, plainText } from "./tabs";

const IMAGE = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp)$/i;

/** @path for Claude: relative to the project when inside it, quoted when it has spaces. */
export function mention(path: string, root: string): string {
  const r = root.replace(/\/$/, "");
  const p = r && path.startsWith(r + "/") ? path.slice(r.length + 1) : path;
  return "@" + (/\s/.test(p) ? `"${p}"` : p);
}

/**
 * Let a text field take pasted images and files dropped from Finder: each is copied into
 * Fawn's data folder (so the task still works after the original is deleted) and its path is
 * inserted at the cursor.
 * With `project` (a chat), dropped files other than images go in as @path instead.
 */
export function acceptFiles(field: HTMLInputElement | HTMLTextAreaElement, project?: () => string) {
  field.dataset.dropTarget = "1";
  const insert = async (paths: string[]) => {
    const kept = await Promise.all(paths.map((p) => {
      // In a chat: a dropped file (not an image) is mentioned as @path, relative inside the project.
      const at = project && !IMAGE.test(p) ? mention(p, project()) : null;
      return at ?? invoke<string>("keep_attachment", { path: p }).catch(() => p).then((k) => quotePath(plainText(k)));
    }));
    const text = kept.join(" ");
    const at = field.selectionStart ?? field.value.length;
    const before = field.value.slice(0, at), after = field.value.slice(field.selectionEnd ?? at);
    const pad = before && !/\s$/.test(before) ? " " : "";
    field.value = before + pad + text + " " + after;
    const pos = (before + pad + text + " ").length;
    field.focus();
    field.setSelectionRange(pos, pos);
    field.dispatchEvent(new Event("input"));
  };
  field.addEventListener("paste", (ev) => {
    const e = ev as ClipboardEvent;
    const items = [...(e.clipboardData?.items ?? [])];
    if (!items.some((i) => i.type.startsWith("image/")) || e.clipboardData?.getData("text/plain")) return;
    e.preventDefault();
    void invoke<string>("clipboard_image").then((p) => insert([p])).catch(() => {});
  });
  field.addEventListener("fawn:drop", (e) => void insert((e as CustomEvent<string[]>).detail));
}
