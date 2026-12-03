import { invoke } from "@tauri-apps/api/core";
import { quotePath, plainText } from "./tabs";

/**
 * Let a text field take pasted images and files dropped from Finder: each is copied into
 * Fawn's data folder (so the task still works after the original is deleted) and its path is
 * inserted at the cursor.
 */
export function acceptFiles(field: HTMLInputElement | HTMLTextAreaElement) {
  field.dataset.dropTarget = "1";
  const insert = async (paths: string[]) => {
    const kept = await Promise.all(paths.map((p) => invoke<string>("keep_attachment", { path: p }).catch(() => p)));
    const text = kept.map((p) => quotePath(plainText(p))).join(" ");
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
