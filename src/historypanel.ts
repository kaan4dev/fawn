/**
 * File history: the versions Fawn kept of one file (history.rs). Pick one to see how it differs
 * from the file now, then restore it or copy it. The file itself is only written on Restore.
 */
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { syntaxHighlighting, LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { unifiedMergeView, Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";
import { writeOwn, humanSize } from "./util";

interface Version { id: string; at: number; source: string; size: number }
const SOURCE: Record<string, string> = { opened: "First seen", before: "Before your save", saved: "Saved in Fawn", claude: "Changed by Claude", codex: "Changed by Codex", agent: "Changed by an agent", restore: "Before a restore" };

function when(ms: number): string {
  const d = new Date(ms), now = new Date();
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return `Today ${time}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

/** Lines added and removed going from `a` to `b`. */
export function lineDelta(a: string, b: string): { add: number; del: number } {
  const ta = Text.of(a.split("\n")), tb = Text.of(b.split("\n"));
  let add = 0, del = 0;
  for (const c of Chunk.build(ta, tb)) {
    if (c.toB > c.fromB) add += tb.lineAt(Math.min(c.endB, tb.length)).number - tb.lineAt(c.fromB).number + 1;
    if (c.toA > c.fromA) del += ta.lineAt(Math.min(c.endA, ta.length)).number - ta.lineAt(c.fromA).number + 1;
  }
  return { add, del };
}

export interface HistoryDeps {
  /** Unsaved edits in the editor for this file. */
  isDirty: (path: string) => boolean;
  discard: (path: string) => void;
  highlight: Parameters<typeof syntaxHighlighting>[0];
  theme: import("@codemirror/state").Extension;
  openFile: (path: string) => void;
}

export async function buildHistory(host: HTMLElement, path: string, d: HistoryDeps, alive: () => boolean) {
  host.classList.add("history");
  const name = path.slice(path.lastIndexOf("/") + 1);
  const list = document.createElement("ol");
  list.className = "hlist";
  const view = document.createElement("div");
  view.className = "hview";
  host.append(list, view);
  const lang = LanguageDescription.matchFilename(languages, name);
  const langExt = lang ? await lang.load().catch(() => null) : null;
  let editor: EditorView | null = null;

  const draw = async () => {
    const [versions, cur] = await Promise.all([
      invoke<Version[]>("history_list", { path }),
      invoke<{ kind: string; content?: string }>("read_text", { path }).then((f) => (f.kind === "text" ? f.content ?? "" : null)).catch(() => null),
    ]);
    if (!alive()) return;
    list.replaceChildren();
    view.replaceChildren();
    if (!versions.length) {
      list.appendChild(Object.assign(document.createElement("p"), { className: "odim", textContent: "No earlier versions yet. Fawn keeps one when the file first opens, when you save it, and when Claude or Codex changes it." }));
      return;
    }
    for (const v of versions) {
      const li = document.createElement("li");
      const top = document.createElement("span");
      top.className = "when";
      top.textContent = when(v.at);
      const sub = document.createElement("span");
      sub.className = "src";
      sub.textContent = `${SOURCE[v.source] ?? v.source} · ${humanSize(v.size)}`;
      li.append(top, sub);
      li.onclick = () => void show(v, cur, li);
      list.appendChild(li);
    }
    // The newest version that differs from the file now is the interesting one.
    const first = list.querySelector("li") as HTMLElement | null;
    if (first) first.click();
  };

  const show = async (v: Version, cur: string | null, li: HTMLElement) => {
    list.querySelectorAll("li").forEach((x) => x.classList.toggle("on", x === li));
    const old = await invoke<string>("history_read", { path, id: v.id }).catch(() => null);
    if (!alive() || old === null) return;
    editor?.destroy();
    view.replaceChildren();
    const bar = document.createElement("div");
    bar.className = "hbar";
    const info = document.createElement("span");
    if (cur === null) info.textContent = "The file is gone or not text now. Restore brings this version back.";
    else if (cur === old) info.textContent = "Same as the file now.";
    else { const dl = lineDelta(old, cur); info.textContent = `Since this version: ${dl.add} line${dl.add === 1 ? "" : "s"} added or changed, ${dl.del} removed. Red is this version, green is now.`; }
    const copy = document.createElement("button");
    copy.textContent = "Copy This Version";
    copy.onclick = () => void navigator.clipboard.writeText(old);
    const restore = document.createElement("button");
    restore.textContent = "Restore This Version";
    restore.className = "primary";
    restore.disabled = cur === old;
    restore.onclick = async () => {
      const dirty = d.isDirty(path);
      const ok = await ask(`${name} goes back to how it was ${when(v.at).toLowerCase()}.${dirty ? " Your unsaved edits to it are thrown away." : ""} The version it has now is kept here, so you can undo this.`, { title: "Restore this version?", okLabel: "Restore", cancelLabel: "Cancel" });
      if (!ok) return;
      if (dirty) d.discard(path);
      await invoke("history_snapshot", { path, source: "restore" }).catch(() => false);
      await writeOwn(path, new TextEncoder().encode(old));
      d.openFile(path);
    };
    bar.append(info, copy, restore);
    view.appendChild(bar);
    if (cur === null) return;
    editor = new EditorView({
      parent: view,
      state: EditorState.create({
        doc: cur,
        extensions: [
          lineNumbers(), EditorView.editable.of(false), EditorState.readOnly.of(true), EditorView.lineWrapping, d.theme, syntaxHighlighting(d.highlight),
          ...(langExt ? [langExt] : []),
          unifiedMergeView({ original: old, gutter: false, mergeControls: false, syntaxHighlightDeletions: true, collapseUnchanged: { margin: 3, minSize: 8 } }),
          EditorView.theme({
            ".cm-changedLine": { backgroundColor: "rgba(127, 174, 111, 0.12) !important" },
            ".cm-changedText": { background: "rgba(127, 174, 111, 0.3) !important" },
            ".cm-deletedChunk": { backgroundColor: "rgba(208, 122, 114, 0.12)", paddingLeft: "6px" },
            ".cm-deletedChunk .cm-deletedText": { background: "rgba(208, 122, 114, 0.3)" },
            ".cm-collapsedLines": { color: "#8e8c88", background: "transparent", fontSize: "11px" },
          }),
        ],
      }),
    });
    const first = editor.dom.querySelector(".cm-deletedChunk, .cm-changedLine");
    first?.scrollIntoView({ block: "center" });
  };
  await draw();
}
