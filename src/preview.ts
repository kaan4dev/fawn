import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { EditorView, lineNumbers, highlightSpecialChars, drawSelection, keymap } from "@codemirror/view";
import { EditorState, Compartment, Text, type StateCommand } from "@codemirror/state";
import { LanguageDescription, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap, highlightSelectionMatches, gotoLine } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { marked } from "marked";
import { humanSize, safeHtml, neuterLinks, writeOwn } from "./util";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { history, historyKeymap, defaultKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { SHEET, DOC } from "./office";
import { settings, onSettings } from "./settings";

/**
 * Syntax colours drawn from the terminal's own ANSI palette, toned for long reading:
 * nothing louder than the text itself, strings (and docstrings) quiet, comments receding.
 */
const C = {
  text: "#dfe4f0", dim: "#8a91a8", faint: "#646b85",
  violet: "#c3a2ff", blue: "#82c3ff", cyan: "#7fe0c4", sand: "#a6e3bd",
  orange: "#ffcf8a", rose: "#f2a3bd", gold: "#ffd58f",
};
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.modifier], color: C.violet },
  { tag: [t.string, t.special(t.string), t.docString, t.character], color: C.sand },
  { tag: [t.regexp, t.escape], color: C.cyan },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: C.faint, fontStyle: "italic" },
  { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom, t.unit], color: C.orange },
  { tag: [t.function(t.variableName), t.function(t.definition(t.variableName)), t.function(t.propertyName)], color: C.blue },
  { tag: [t.definition(t.variableName)], color: C.text },
  { tag: [t.className, t.typeName, t.namespace, t.definition(t.typeName)], color: C.cyan },
  { tag: [t.self, t.special(t.variableName), t.standard(t.variableName)], color: C.rose },
  { tag: [t.meta, t.annotation, t.processingInstruction], color: C.rose },
  { tag: [t.propertyName, t.attributeValue], color: C.text },
  { tag: [t.attributeName], color: C.gold },
  { tag: [t.tagName, t.angleBracket], color: C.rose },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.derefOperator], color: C.dim },
  { tag: t.heading, color: C.text, fontWeight: "650" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.strong], fontWeight: "650" },
  { tag: [t.link, t.url], color: C.blue, textDecoration: "underline" },
  { tag: [t.labelName, t.macroName], color: C.gold },
  { tag: t.invalid, color: C.rose },
  { tag: [t.inserted], color: "#a9c98a" },
  { tag: [t.deleted], color: C.rose },
]);

const NOTES_THEME = EditorView.theme({
  ".cm-content": { padding: "16px 0 40px", caretColor: "#7fe0c4", fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif", fontSize: "13px", lineHeight: "1.6" },
  ".cm-line": { padding: "0 20px" },
  ".cm-cursor": { borderLeftColor: "#7fe0c4" },
});

const PANEL_THEME = EditorView.theme({
  "&": { color: C.text, backgroundColor: "transparent", height: "100%" },
  ".cm-scroller": { fontFamily: '"SF Mono", ui-monospace, Menlo, monospace', lineHeight: "1.65", letterSpacing: "-0.01em", fontSize: "var(--preview-font, 12px)" },
  ".cm-content": { padding: "12px 0 32px", caretColor: "#7fe0c4" },
  ".cm-cursor": { borderLeftColor: "#7fe0c4", borderLeftWidth: "2px" },
  ".cm-matchingBracket": { backgroundColor: "rgba(142, 170, 230, 0.25)", outline: "none" },
  ".cm-line": { padding: "0 20px 0 6px" },
  ".cm-gutters": { backgroundColor: "transparent", color: "rgba(170, 180, 210, 0.30)", border: "none", paddingLeft: "10px" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "28px", fontSize: "11px", paddingRight: "6px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "rgba(142, 170, 230, 0.22) !important" },
  ".cm-selectionMatch": { backgroundColor: "rgba(227, 194, 127, 0.14)" },
  ".cm-searchMatch": { backgroundColor: "rgba(227, 194, 127, 0.25)", outline: "none" },
  ".cm-searchMatch-selected": { backgroundColor: "rgba(227, 194, 127, 0.5)" },
  "&.cm-focused": { outline: "none" },
  ".cm-panels": { backgroundColor: "#202125", color: C.text, borderBottom: "1px solid rgba(255,255,255,.07)" },
  ".cm-panels input, .cm-panels button": { fontFamily: "inherit", fontSize: "12px" },
  ".cm-textfield": { backgroundColor: "#17181b", border: "1px solid rgba(255,255,255,.1)", borderRadius: "5px", color: C.text },
  ".cm-button": { backgroundImage: "none", backgroundColor: "#2b2c31", border: "none", borderRadius: "5px", color: C.text },
}, { dark: true });

type FileContent = { kind: "text"; content: string; truncated: boolean } | { kind: "binary"; size: number };

/** A file you edited and left without saving: kept, undo history and all, until you save or discard it. */
interface Draft { state: EditorState; disk: Text; stamp: string; conflict: boolean }
/** The file open in the editor right now. `disk` is the text it was loaded from (or last saved as). */
interface Current { path: string; name: string; disk: Text; conflict: boolean; dirty: boolean; comparing: boolean }

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|icns|heic|heif|avif|tiff?)$/i;
const IMAGE_TYPE: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  bmp: "image/bmp", ico: "image/x-icon", icns: "image/icns", heic: "image/heic", heif: "image/heif", avif: "image/avif", tif: "image/tiff", tiff: "image/tiff",
};
const RICH = /\.(rtf|rtfd|doc|odt|wordml|webarchive)$/i;
const ARCHIVE = /\.(zip|jar|apk|ipa|whl|tar|tgz|tbz2?|txz|gz|bz2|xz)$/i;
const PLIST = /\.plist$/i;
const VIDEO = /\.(mp4|mov|m4v|webm)$/i;
const AUDIO = /\.(mp3|wav|m4a|aac|flac|ogg|oga|opus|aiff?|caf)$/i;
const PDF = /\.pdf$/i;
const MD = /\.(md|markdown|mdx)$/i;
const CSV = /\.(csv|tsv)$/i;
/** Files that open as a table to read; the spreadsheet editor is their second view. */
const TABLE = /\.(csv|tsv|xlsx|xlsm)$/i;


/** The file card above the preview: a tile with the file's kind, and the folder it is in. */
const KIND_HUE: Record<string, number> = { py: 215, md: 170, mdx: 170, txt: 200, csv: 145, tsv: 145, xlsx: 145, xls: 145, pdf: 350, json: 40, sql: 265, ts: 50, js: 50, rs: 20, sh: 120, twb: 230, docx: 220, png: 300, jpg: 300 };
export function fileHead(path: string | null, label?: string) {
  const tile = document.getElementById("pv-tile"), meta = document.getElementById("pv-meta");
  if (!tile || !meta) return;
  if (!path) { tile.textContent = ""; meta.textContent = label ?? ""; return; }
  const name = path.split("/").pop() ?? path;
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  tile.textContent = (ext || "file").slice(0, 4).toUpperCase();
  tile.style.setProperty("--hue", String(KIND_HUE[ext] ?? 225));
  const dirs = path.split("/").slice(0, -1).filter(Boolean);
  meta.textContent = dirs.slice(-2).join(" / ");
  meta.title = path;
}

/** Keep a version in the file history (history.rs); never in the way of saving. */
const snap = (path: string, source: string) => invoke("history_snapshot", { path, source }).catch(() => false);

export class Preview {
  path: string | null = null;
  private view: EditorView | null = null;
  private token = 0;
  /** "source" shows Markdown as text, "changes" shows the git diff. */
  private mode: "default" | "source" | "changes" = "default";
  private changed = false;
  get isChanged() { return this.changed; }

  constructor(private body: HTMLElement, private nameEl: HTMLElement, private modeSeg: HTMLElement,
              private actionBtns: HTMLElement[]) {
    const applyFont = () => document.documentElement.style.setProperty("--preview-font", settings.previewFontSize + "px");
    applyFont();
    onSettings(applyFont);
    modeSeg.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-mode]");
      if (!b || !this.path) return;
      this.mode = b.dataset.mode as typeof this.mode;
      this.show(this.path, this.changed, true);
    });
  }

  /** Follow the open file: when something else (an agent, git) changes it, show the new version. */
  private stamp = "";
  private stampPath = "";
  private watching = false;
  private watch() {
    if (this.watching) return;
    this.watching = true;
    addEventListener("fawn:writing", (e) => { if ((e as CustomEvent).detail === this.stampPath) this.stampPath = ""; });
    addEventListener("fawn:wrote", (e) => { const p = (e as CustomEvent).detail; if (p === this.path) void this.takeStamp(p); });
    setInterval(() => void this.checkStamp(), 1500);
  }
  private async checkStamp() {
    const path = this.path;
    if (document.hidden || !path || !path.startsWith("/") || path !== this.stampPath) return;
    const s = await invoke<string>("file_stamp", { path }).catch(() => "");
    if (path !== this.path || path !== this.stampPath || !s || s === this.stamp) return;
    this.stamp = s;
    // Never throw away your unsaved edits: say that the file changed and let you choose.
    if (this.cur?.path === path && this.view && !this.view.state.doc.eq(this.cur.disk)) {
      this.cur.conflict = true;
      return this.conflictBar();
    }
    if (this.body.querySelector("[data-unsaved]")) return;
    const scroller = this.view?.scrollDOM ?? this.body;
    const top = scroller.scrollTop;
    const sel = this.view?.state.selection.main.head ?? -1;
    await this.show(path, this.changed, true);
    if (path !== this.path) return;
    const after = this.view?.scrollDOM ?? this.body;
    after.scrollTop = top;
    if (this.view && sel >= 0) this.view.dispatch({ selection: { anchor: Math.min(sel, this.view.state.doc.length) } });
    requestAnimationFrame(() => { after.scrollTop = top; });
  }
  private async takeStamp(path: string) {
    this.stampPath = path;
    this.stamp = path.startsWith("/") ? await invoke<string>("file_stamp", { path }).catch(() => "") : "";
  }

  clear() {
    this.stash();
    this.token++;
    this.path = null;
    this.reset();
    this.nameEl.textContent = "No file selected";
    this.nameEl.classList.add("none");
    this.nameEl.title = "";
    this.actionBtns.forEach((b) => b.classList.add("hidden"));
    this.modeSeg.classList.add("hidden");
    this.onHead(null);
  }

  /** Frees what the shown file holds outside the DOM (a PDF document and its worker). */
  private cleanup: (() => void) | null = null;

  private reset() {
    this.cleanup?.(); this.cleanup = null;
    this.stash();
    this.viewIsFile = false;
    this.reviewing = false;
    this.view?.destroy();
    this.view = null;
    this.body.onclick = null;
    this.body.replaceChildren();
  }

  private msg(text: string) {
    const d = document.createElement("div");
    d.className = "msg";
    d.textContent = text;
    this.body.appendChild(d);
  }

  /** Bar title + action buttons for a file, a web page or the notes. */
  private head(title: string, tip: string, actions: boolean) {
    this.nameEl.textContent = title;
    this.nameEl.title = tip;
    this.nameEl.classList.remove("none");
    this.actionBtns.forEach((b) => b.classList.toggle("hidden", !actions));
    this.modeSeg.classList.add("hidden");
    fileHead(actions ? this.path : null);
    this.onHead(actions ? this.path : null);
  }
  /** The title bar now shows `path` (null: not a file). The app shows or hides its Run button. */
  onHead: (path: string | null) => void = () => {};

  /** A panel built by someone else (overview, git review, secrets…), shown like any preview. */
  async showCustom(key: string, title: string, tip: string, build: (host: HTMLElement, alive: () => boolean) => void | Promise<void>) {
    const my = ++this.token;
    this.stash();
    this.path = key;
    this.reset();
    this.head(title, tip, false);
    const host = document.createElement("div");
    host.className = "panel-host";
    this.body.appendChild(host);
    await build(host, () => my === this.token);
  }

  /** A small Markdown editor for a text that is not a file in the project (prompt library). */
  async showTextEditor(key: string, title: string, tip: string, text: string, onSave: (text: string) => void) {
    const my = ++this.token;
    this.path = key;
    this.reset();
    this.head(title, tip, false);
    const { markdown } = await import("@codemirror/lang-markdown");
    if (my !== this.token) return;
    let timer = 0;
    this.view = new EditorView({
      parent: this.body,
      state: EditorState.create({
        doc: text,
        extensions: [
          highlightSpecialChars(), drawSelection(), EditorView.lineWrapping, PANEL_THEME, NOTES_THEME,
          syntaxHighlighting(highlight), markdown(), history(), keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorView.updateListener.of((u) => { if (u.docChanged) { clearTimeout(timer); const t = u.state.doc.toString(); timer = window.setTimeout(() => onSave(t), 400); } }),
        ],
      }),
    });
    this.view.focus();
  }

  /**
   * A quick scratch file: plain text, kept between launches, no name yet. ⌘S (or Save As…)
   * asks where to save it and under which name, so the format is chosen by the extension then.
   */
  async showScratch(root: string, onSaved: (path: string) => void) {
    const my = ++this.token;
    this.path = "scratch:";
    this.reset();
    this.head("Untitled", "A new file, not saved yet. ⌘S saves it.", false);
    const bar = document.createElement("div");
    bar.className = "office-bar";
    const status = document.createElement("span");
    status.className = "office-status";
    status.textContent = "New file. ⌘S saves it; the name you give sets the format.";
    const saveBtn = document.createElement("button");
    saveBtn.textContent = "Save As…";
    bar.append(status, saveBtn);
    this.body.appendChild(bar);
    const KEY = "fawn.scratch";
    let timer = 0;
    const saveAs = async () => {
      if (!this.view) return;
      const { save } = await import("@tauri-apps/plugin-dialog");
      const target = await save({ title: "Save new file", defaultPath: `${root}/untitled.txt` });
      if (!target || !this.view) return;
      try {
        await writeOwn(target, new TextEncoder().encode(this.view.state.doc.toString()));
        clearTimeout(timer);
        localStorage.removeItem(KEY);
        onSaved(target);
      } catch (e) { status.textContent = `Could not save: ${e}. Pick a folder you can write to.`; }
    };
    saveBtn.onclick = () => void saveAs();
    if (my !== this.token) return;
    this.view = new EditorView({
      parent: this.body,
      state: EditorState.create({
        doc: localStorage.getItem(KEY) ?? "",
        extensions: [
          lineNumbers(), highlightSpecialChars(), drawSelection(), highlightSelectionMatches(),
          search({ top: true }), EditorView.lineWrapping, PANEL_THEME, history(), closeBrackets(),
          keymap.of([
            { key: "Mod-s", preventDefault: true, run: () => { void saveAs(); return true; } },
            ...searchKeymap, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab,
          ]),
          // Kept as you type, so switching away (or quitting) never loses it.
          EditorView.updateListener.of((u) => { if (u.docChanged) { clearTimeout(timer); const t = u.state.doc.toString(); timer = window.setTimeout(() => t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY), 300); } }),
        ],
      }),
    });
    this.view.focus();
  }

  /** A local dev server (or any page) inside the panel. */
  showUrl(url: string) {
    const my = ++this.token;
    this.path = url;
    this.reset();
    this.head(url.replace(/^https?:\/\//, ""), url, false);
    const bar = document.createElement("div");
    bar.className = "web-bar";
    bar.innerHTML = `<button data-a="reload" title="Reload">Reload</button><button data-a="window" title="Open in a Fawn window of its own: logins and cookies work there">Open in Window</button><button data-a="open" title="Open in your browser">Open in Browser</button>`;
    const frame = document.createElement("iframe");
    frame.className = "web";
    // No same-origin: the page can run its scripts but can never reach Fawn itself.
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-modals allow-downloads");
    const load = () => {
      // Many apps refuse to be shown inside another page; the frame would just stay blank.
      void invoke<string | null>("frame_check", { url }).then((why) => {
        if (my !== this.token) return;
        if (!why) { frame.src = url; return; }
        const n = document.createElement("div");
        n.className = "web-refused";
        const host = url.replace(/^https?:\/\//, "").split("/")[0];
        n.innerHTML = `<b></b><p></p><div><button data-a="window" class="primary">Open in Window</button><button data-a="open">Open in Browser</button></div>`;
        n.querySelector("b")!.textContent = `${host} does not allow being shown inside another app`;
        n.querySelector("p")!.textContent = why === "x-frame-options"
          ? "Its X-Frame-Options header says so. Open it in a Fawn window of its own instead: it works the same there, logins included."
          : "Its Content-Security-Policy (frame-ancestors) says so. Open it in a Fawn window of its own instead: it works the same there, logins included.";
        frame.replaceWith(n);
      });
    };
    load();
    this.body.onclick = (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-a]")?.dataset.a;
      if (!a || this.path !== url) return;
      if (a === "reload") { if (!frame.isConnected) this.showUrl(url); else { frame.src = "about:blank"; load(); } }
      if (a === "open") invoke("open_url", { url });
      if (a === "window") invoke("open_web_window", { url }).catch((err) => this.msg(String(err)));
    };
    this.body.append(bar, frame);
  }

  /** The project's notes: Markdown, saved as you type, optionally mirrored to Apple Notes. */
  async showNotes(root: string, name: string) {
    const my = ++this.token;
    const [file, text] = await invoke<[string, string]>("read_note", { root });
    if (my !== this.token) return;
    this.path = "notes:" + root;
    this.reset();
    this.head(`${name} notes`, `${file}\nSaved automatically, only on this Mac.`, false);
    this.notesFile = file;
    let doc = text;
    let mode: "write" | "read" = text.trim() ? "read" : "write";

    const bar = document.createElement("div");
    bar.className = "web-bar notes-bar";
    const seg = document.createElement("div");
    seg.className = "seg";
    const status = document.createElement("span");
    status.className = "notes-status";
    const btn = (label: string, title: string, run: () => void) => {
      const b = document.createElement("button");
      b.textContent = label; b.title = title; b.onclick = run;
      return b;
    };
    const holder = document.createElement("div");
    holder.className = "notes-holder";
    this.body.append(bar, holder);

    // Apple Notes mirror, a few seconds after typing stops.
    let syncTimer = 0;
    const syncNow = async () => {
      if (!settings.appleNotes) { status.textContent = ""; return; }
      status.textContent = "Copying to Apple Notes…";
      try {
        const { marked } = await import("marked");
        const html = await safeHtml(await marked.parse(doc || " "));
        await invoke("apple_notes_sync", { title: `Fawn: ${name}`, html });
        if (my === this.token) status.textContent = "In Apple Notes";
      } catch (err) {
        if (my === this.token) { status.textContent = "Apple Notes: not copied"; status.title = String(err); }
      }
    };
    const scheduleSync = () => { clearTimeout(syncTimer); syncTimer = window.setTimeout(syncNow, 2500); };
    let saveTimer = 0;
    const save = (next: string) => {
      doc = next;
      clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => invoke("write_note", { root, text: doc }), 400);
      scheduleSync();
    };

    const render = async () => {
      this.view?.destroy();
      this.view = null;
      holder.replaceChildren();
      seg.replaceChildren(...(["read", "write"] as const).map((m) => {
        const b = document.createElement("button");
        b.textContent = m === "read" ? "Read" : "Write";
        b.classList.toggle("on", m === mode);
        b.onclick = () => { if (mode !== m) { mode = m; void render(); } };
        return b;
      }));
      if (mode === "read") {
        const { marked } = await import("marked");
        const div = document.createElement("div");
        div.className = "md notes-read";
        div.innerHTML = doc.trim() ? await safeHtml(await marked.parse(doc)) : "";
        if (!doc.trim()) {
          const empty = document.createElement("p");
          empty.className = "notes-empty";
          empty.textContent = "No notes yet. Choose Write to start: tasks, decisions, links, anything about this project.";
          div.appendChild(empty);
        }
        // Task list boxes are live: ticking one rewrites "- [ ]" to "- [x]" in the note.
        const lines = doc.split("\n");
        const taskLines = lines.map((l, i) => (/^\s*[-*+] \[[ xX]\]/.test(l) ? i : -1)).filter((i) => i >= 0);
        div.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box, k) => {
          box.disabled = false;
          box.onchange = () => {
            const i = taskLines[k];
            if (i === undefined) return;
            lines[i] = lines[i].replace(/\[[ xX]\]/, box.checked ? "[x]" : "[ ]");
            save(lines.join("\n"));
          };
        });
        neuterLinks(div, (url) => invoke("open_url", { url }));
        holder.appendChild(div);
        return;
      }
      const { markdown } = await import("@codemirror/lang-markdown");
      if (my !== this.token) return;
      this.view = new EditorView({
        parent: holder,
        state: EditorState.create({
          doc,
          extensions: [
            highlightSpecialChars(), drawSelection(), EditorView.lineWrapping, PANEL_THEME, NOTES_THEME,
            syntaxHighlighting(highlight), markdown(), search({ top: true }), keymap.of(searchKeymap),
            EditorView.updateListener.of((u) => { if (u.docChanged) save(u.state.doc.toString()); }),
            EditorView.contentAttributes.of({ "aria-label": "Project notes", spellcheck: "true" }),
          ],
        }),
      });
      this.view.dispatch({ selection: { anchor: this.view.state.doc.length } });
      this.view.focus();
    };

    bar.append(seg,
      btn("Type Path for AI", "Types the notes file path into the terminal, so the AI assistant you are using can read it", () => this.onTypePath(file)),
      btn("Show in Finder", "Show the notes file", () => invoke("reveal_in_finder", { path: file })),
      status);
    await render();
    if (settings.appleNotes && doc.trim()) scheduleSync();
  }
  onTypePath: (path: string) => void = () => {};
  notesFile = "";

  async show(path: string, changed = false, keepMode = false, line = 0) {
    const my = ++this.token;
    this.stash();
    const name = path.split("/").pop() ?? path;
    if (!keepMode && path !== this.path) this.mode = "default";
    // Unsaved edits to a Markdown file are text: show them as text.
    const draft = this.drafts.get(path);
    if (draft && MD.test(name) && this.mode === "default") this.mode = "source";
    this.changed = changed;
    if (this.mode === "changes" && !changed) this.mode = "default";
    this.path = path;
    this.watch();
    // A draft remembers which version of the file it was based on, so a newer one is noticed.
    if (draft?.stamp) { this.stampPath = path; this.stamp = draft.stamp; } else void this.takeStamp(path);
    this.nameEl.textContent = name;
    fileHead(path);
    this.nameEl.title = path;
    this.nameEl.classList.remove("none");
    this.actionBtns.forEach((b) => b.classList.remove("hidden"));
    this.onHead(path);
    // Segments: File (or Rendered/Source for Markdown) and Changes when git sees an edit.
    const segs: [string, string][] = MD.test(name) ? [["default", "Rendered"], ["source", "Source"]] : TABLE.test(name) ? [["default", "Table"], ["source", "Spreadsheet"]] : [["default", "File"]];
    if (changed) segs.push(["changes", "Changes"]);
    this.modeSeg.replaceChildren(...segs.map(([m, label]) => {
      const b = document.createElement("button");
      b.dataset.mode = m;
      b.textContent = label;
      b.classList.toggle("on", m === this.mode);
      return b;
    }));
    this.modeSeg.classList.toggle("hidden", segs.length < 2);

    if (this.mode === "changes") {
      let diff = "";
      try { diff = await invoke<string>("git_diff", { path }); } catch (e) { diff = ""; }
      if (my !== this.token) return;
      this.reset();
      if (!diff.trim()) return this.msg("No changes since the last commit.");
      return this.code(diff, "x.diff", my, 0, false);
    }

    // CSV reads as a table; Spreadsheet (in •••) opens the editor.
    if (CSV.test(name) && this.mode === "default") {
      const data = await invoke<FileContent>("read_text", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (!data || data.kind === "binary") return this.msg("This file could not be read as text.");
      const { renderTable } = await import("./tableview");
      if (my !== this.token) return;
      const { rows, cols } = renderTable(this.body, data.content, /\.tsv$/i.test(name));
      const meta = document.getElementById("pv-meta");
      if (meta) meta.textContent += ` · ${rows} row${rows === 1 ? "" : "s"}, ${cols} column${cols === 1 ? "" : "s"}`;
      return;
    }
    if (TABLE.test(name) && !CSV.test(name) && this.mode === "default") {
      const buf = await invoke<ArrayBuffer>("read_bytes", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (!buf) return this.msg("This workbook could not be read.");
      try {
        const { renderWorkbook } = await import("./tableview");
        const { rows, cols, sheets } = await renderWorkbook(this.body, buf);
        if (my !== this.token) return;
        const meta = document.getElementById("pv-meta");
        if (meta) meta.textContent += ` · ${sheets} sheet${sheets === 1 ? "" : "s"}, ${rows} rows, ${cols} columns`;
      } catch (e) { if (my === this.token) { this.reset(); this.msg(`This workbook could not be opened: ${e}`); } }
      return;
    }
    if (SHEET.test(name) || DOC.test(name)) {
      this.reset();
      const office = await import("./office");
      if (my !== this.token) return;
      const alive = () => my === this.token;
      const host = document.createElement("div");
      host.className = "office";
      this.body.appendChild(host);
      try { await (SHEET.test(name) ? office.openSheet : office.openDoc)(host, path, alive); }
      catch (e) { if (alive()) { this.reset(); this.msg(`This file could not be opened: ${e}`); } }
      return;
    }

    const src = () => convertFileSrc(path);
    if (IMAGE.test(name)) {
      // Read the bytes ourselves: works for any folder, and an SVG inside <img> can never run script.
      const buf = await invoke<ArrayBuffer>("read_bytes", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (!buf) return this.quickLook(path, my);
      const ext = name.split(".").pop()!.toLowerCase();
      const img = document.createElement("img");
      img.src = this.blob(new Blob([buf], { type: IMAGE_TYPE[ext] ?? "application/octet-stream" }));
      img.onerror = () => { if (my === this.token) { this.reset(); void this.quickLook(path, my); } };
      img.onload = () => { if (my === this.token) this.nameEl.title = `${path}\n${img.naturalWidth} × ${img.naturalHeight}`; };
      return this.body.appendChild(img);
    }
    if (VIDEO.test(name) || AUDIO.test(name)) {
      this.reset();
      const m = document.createElement(VIDEO.test(name) ? "video" : "audio");
      m.src = src(); m.controls = true;
      return this.body.appendChild(m);
    }
    if (PDF.test(name)) {
      // Read the bytes and check they really are a PDF: an HTML file named .pdf would
      // otherwise run as a page. The blob URL carries the PDF type explicitly.
      const buf = await invoke<ArrayBuffer>("read_bytes", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (!buf || new TextDecoder().decode(buf.slice(0, 5)) !== "%PDF-") return this.msg("This file is not a valid PDF.");
      this.body.append(this.pdfBar(path));
      const host = document.createElement("div");
      host.className = "pdf-host";
      this.body.append(host);
      try {
        const { mountPdf } = await import("./pdfview");
        if (my !== this.token) return;
        const free = await mountPdf(host, new Uint8Array(buf));
        if (my !== this.token) { free(); return; }
        this.cleanup = free;
      } catch (e) {
        if (my !== this.token) return;
        host.remove();
        // pdf.js could not read it (damaged or encrypted): Quick Look may still show it.
        console.warn("pdf.js:", e);
        return this.quickLook(path, my);
      }
      return;
    }

    if (RICH.test(name)) {
      const html = await invoke<string>("rich_html", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (html === null) return this.quickLook(path, my);
      const div = document.createElement("div");
      div.className = "md rich";
      div.innerHTML = await safeHtml(html.replace(/<head>[\s\S]*?<\/head>/i, ""));
      neuterLinks(div, (url) => invoke("open_url", { url }));
      return this.body.appendChild(div);
    }
    if (ARCHIVE.test(name) && !/\.(gz|bz2|xz)$/i.test(name.replace(/\.tar\.(gz|bz2|xz)$/i, ".tgz"))) {
      const files = await invoke<string[]>("archive_list", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (!files) return this.quickLook(path, my);
      const n = document.createElement("div");
      n.className = "note";
      n.textContent = `${files.length >= 5000 ? "5000+" : files.length} item${files.length === 1 ? "" : "s"} in this archive. Open it in Finder to extract.`;
      return this.code(files.join("\n"), "list.txt", my).then(() => this.body.prepend(n));
    }
    if (PLIST.test(name)) {
      const xml = await invoke<string>("plist_text", { path }).catch(() => null);
      if (my !== this.token) return;
      this.reset();
      if (xml !== null) return this.code(xml, "x.xml", my);
    }

    let data: FileContent;
    try { data = await invoke<FileContent>("read_text", { path }); }
    catch (e) { if (my === this.token) { this.reset(); this.msg(String(e)); } return; }
    if (my !== this.token) return;
    this.reset();

    if (data.kind === "binary") return this.quickLook(path, my, data.size);
    if (data.truncated) {
      const n = document.createElement("div");
      n.className = "note";
      n.textContent = "Very large file. Showing the first 64 MB, read only.";
      this.body.appendChild(n);
    }

    if (MD.test(name) && this.mode !== "source") {
      const div = document.createElement("div");
      div.className = "md";
      // Sanitised: the webview can talk to the PTY, so untrusted HTML must never run.
      div.innerHTML = await safeHtml(await marked.parse(data.content));
      if (my !== this.token) return;
      neuterLinks(div, (url) => invoke("open_url", { url }));
      if (!data.truncated) this.renderedBar(div, path, my);
      return this.body.appendChild(div);
    }

    this.viewIsFile = true;
    return this.code(data.content, name, my, line, !data.truncated);
  }

  /** Page tools above a PDF. Each asks for pages like "1-3, 5", then reloads the file. */
  private pdfBar(path: string) {
    const bar = document.createElement("div");
    bar.className = "web-bar pdf-bar";
    const count = document.createElement("span");
    count.className = "pdf-count";
    bar.appendChild(count);
    import("./pdftools").then((t) => t.pageCount(path)).then((n) => (count.textContent = `${n} page${n === 1 ? "" : "s"}`)).catch(() => {});
    const reload = () => this.show(path, this.changed, true);
    const fail = (err: unknown) => message(String(err instanceof Error ? err.message : err), { title: "PDF", kind: "error" });
    const withPages = (title: string, hint: string, run: (pages: number[]) => Promise<unknown>) => async () => {
      const t = await import("./pdftools");
      const n = await t.pageCount(path);
      const { openPrompt } = await import("./palette");
      openPrompt({
        placeholder: `Pages, e.g. 1-3, 5 (this file has ${n})`,
        hint, multiline: false, value: n === 1 ? "1" : "",
        onSubmit: async (v) => {
          const pages = t.parsePages(v, n);
          if (!pages) return message(`“${v}” is not a page list for a ${n}-page file. Use numbers and ranges like 1-3, 5.`, { title, kind: "error" });
          try { await run(pages); } catch (err) { fail(err); }
        },
        onClose: () => {},
      });
    };
    const tools: [string, () => void][] = [
      ["Rotate", withPages("Rotate", "Turns these pages 90° clockwise. The original is backed up.", async (p) => { await (await import("./pdftools")).rotate(path, p, 90); reload(); })],
      ["Delete Pages", withPages("Delete pages", "Removes these pages. The original is backed up.", async (p) => { await (await import("./pdftools")).remove(path, p); reload(); })],
      ["Extract Pages", withPages("Extract pages", "Copies these pages into a new PDF next to this one.", async (p) => { const out = await (await import("./pdftools")).extract(path, p); this.onCreated(out); })],
      ["Add PDFs…", async () => { try { if (await (await import("./pdftools")).mergeInto(path)) reload(); } catch (err) { fail(err); } }],
    ];
    for (const [label, run] of tools) {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = run;
      bar.appendChild(b);
    }
    return bar;
  }
  /** Called with a newly written file (e.g. extracted pages) so the tree can show it. */
  onCreated: (path: string) => void = () => {};

  private blobs: string[] = [];
  private blob(b: Blob) {
    this.blobs.forEach((u) => URL.revokeObjectURL(u));
    const u = URL.createObjectURL(b);
    this.blobs = [u];
    return u;
  }

  /** Anything else: the same picture Finder shows when you press Space. */
  private async quickLook(path: string, my: number, size?: number) {
    const png = await invoke<ArrayBuffer>("quicklook", { path }).catch(() => null);
    if (my !== this.token) return;
    this.reset();
    if (!png) return this.msg(`No preview for this kind of file${size ? ` (${humanSize(size)})` : ""}. Open it in its default app with the ↗ button.`);
    const n = document.createElement("div");
    n.className = "note";
    n.textContent = "Quick Look preview. Open it in its default app to edit.";
    const img = document.createElement("img");
    img.src = this.blob(new Blob([png], { type: "image/png" }));
    this.body.append(n, img);
  }

  // ---------- editing files: drafts, saving, a newer version on disk ----------
  private drafts = new Map<string, Draft>();
  private cur: Current | null = null;
  /** True while the editor shows the file itself (not a diff, an archive listing, a plist). */
  private viewIsFile = false;
  private cmp = new Compartment();
  private marks = new Compartment();
  /** Unsaved edits appeared or went away somewhere: redraw the tabs. */
  onDirty: () => void = () => {};
  /** Who most likely changed a file on disk ("Claude", "Codex"), or "" when unknown. */
  whoChanged: (path: string) => string = () => "";
  /** ⌘L in the editor: hand the selection to the agent. */
  onSendSelection: () => void = () => {};
  /** The agent the selection would go to ("Claude", "Codex"), or "". */
  agentName: () => string = () => "";
  /** A file got a new name (notes.txt → notes.md): update the tabs that point at it. */
  onRenamed: (from: string, to: string) => void = () => {};

  /**
   * Selecting text in rendered Markdown shows the same bar as the editor. A button switches to the
   * source with that text selected, then formats it (or hands it to the agent).
   */
  private renderedBar(div: HTMLElement, path: string, my: number) {
    let bar: HTMLElement | null = null;
    const hide = () => { bar?.remove(); bar = null; };
    div.addEventListener("mousedown", hide);
    div.addEventListener("keydown", hide);
    div.addEventListener("mouseup", () => setTimeout(async () => {
      const sel = getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || !sel.rangeCount || !text || !div.contains(sel.anchorNode) || my !== this.token) return;
      const fb = await import("./formatbar");
      if (my !== this.token) return;
      hide();
      const act = (cmd: StateCommand | null) => { hide(); void this.editFromRendered(path, text, cmd); };
      bar = fb.barDom("md", this.agentName(), (cmd) => act(cmd), () => act(null), () => void navigator.clipboard.writeText(sel.toString()));
      bar.classList.add("floating");
      this.body.appendChild(bar);
      const r = sel.getRangeAt(0).getBoundingClientRect(), host = this.body.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left - host.left, host.width - bar.offsetWidth - 8));
      const above = r.top - host.top - bar.offsetHeight - 8;
      bar.style.left = `${left}px`;
      bar.style.top = `${(above < 4 ? r.bottom - host.top + 8 : above) + this.body.scrollTop}px`;
    }, 0));
  }

  private async editFromRendered(path: string, text: string, cmd: StateCommand | null) {
    this.mode = "source";
    await this.show(path, this.changed, true);
    const view = this.view as EditorView | null;
    if (!view || this.path !== path) return;
    // The rendered text has no Markdown marks; find it in the source, or at least its first line.
    const doc = view.state.doc.toString();
    let at = doc.indexOf(text), len = text.length;
    if (at < 0) { const first = text.split("\n")[0].trim(); at = first ? doc.indexOf(first) : -1; len = first.length; }
    view.focus();
    if (at < 0) return;
    view.dispatch({ selection: { anchor: at, head: at + len }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
    if (cmd) cmd(view); else this.onSendSelection();
  }

  /** Plain text cannot hold bold or headings: offer to turn the file into Markdown, then format. */
  private async toMarkdown(then: StateCommand) {
    const c = this.cur;
    if (!c || !this.view) return;
    const next = c.name.replace(/\.[^.]*$/, "") + ".md";
    if (!(await ask(`Plain text files cannot keep bold, italic, headings or lists. Turn ${c.name} into ${next}, a Markdown file that can? The text stays the same.`,
      { title: "Turn into Markdown?", okLabel: "Turn into Markdown", cancelLabel: "Cancel" }))) return;
    if (this.cur !== c || !this.view) return;
    const sel = this.view.state.selection;
    if (c.dirty && !(await this.saveCode())) return;
    let to: string;
    try { to = await invoke<string>("change_extension", { path: c.path, ext: "md" }); }
    catch (e) { return void message(String(e), { title: "Could not turn it into Markdown", kind: "error" }); }
    this.cur = null; // just saved: nothing to keep as a draft
    this.onRenamed(c.path, to);
    this.mode = "source";
    await this.show(to, this.changed, true);
    const view = this.view as EditorView | null;
    if (!view || this.path !== to) return;
    try { view.dispatch({ selection: sel }); } catch { /* the text changed meanwhile */ }
    then(view);
    view.focus();
  }

  /** Kept for callers from before drafts existed: leaving a file never loses edits now. */
  async confirmLeave(): Promise<boolean> { return true; }

  isDirty(path: string) { return this.drafts.has(path) || (this.cur?.path === path && this.cur.dirty); }
  dirtyPaths(): string[] { return [...new Set([...this.drafts.keys(), ...(this.cur?.dirty ? [this.cur.path] : [])])]; }

  /** Leaving the open file: keep its edits as a draft, or forget the draft once it matches disk again. */
  private stash() {
    const c = this.cur;
    if (!c || !this.view) return;
    this.cur = null;
    if (c.comparing) this.view.dispatch({ effects: this.cmp.reconfigure([]) });
    if (this.view.state.doc.eq(c.disk)) {
      if (this.drafts.delete(c.path)) this.onDirty();
    } else {
      this.drafts.set(c.path, { state: this.view.state, disk: c.disk, stamp: this.stampPath === c.path ? this.stamp : "", conflict: c.conflict });
      this.onDirty();
    }
  }

  private updateDirty() {
    const c = this.cur;
    if (!c || !this.view) return;
    const dirty = !this.view.state.doc.eq(c.disk);
    if (dirty === c.dirty) return;
    c.dirty = dirty;
    if (this.path === c.path) {
      this.nameEl.textContent = (dirty ? "● " : "") + c.name;
      this.nameEl.classList.toggle("edited", dirty);
      this.nameEl.title = dirty ? `${c.path}\nEdited. ⌘S saves.` : c.path;
    }
    this.onDirty();
  }

  /** Throw away the edits to a file and show what is on disk. */
  discard(path: string) {
    this.drafts.delete(path);
    if (this.cur?.path === path) {
      this.cur = null;
      if (this.path === path) void this.show(path, this.changed, true);
    }
    this.onDirty();
  }

  /** Save a file's edits, whether it is on screen or a draft. False when you chose not to. */
  async saveFile(path: string, force = false): Promise<boolean> {
    if (this.cur?.path === path) return this.saveCode(force);
    const d = this.drafts.get(path);
    if (!d) return true;
    const now = await invoke<string>("file_stamp", { path }).catch(() => "");
    if (!force && d.stamp && now && now !== d.stamp) return false;
    await snap(path, "before");
    await writeOwn(path, new TextEncoder().encode(d.state.doc.toString()));
    void snap(path, "saved");
    this.drafts.delete(path);
    this.onDirty();
    return true;
  }

  /** Save everything unsaved. Files that also changed on disk are listed and saved only if you agree. */
  async saveAll(): Promise<boolean> {
    const held: string[] = [];
    for (const p of this.dirtyPaths()) if (!(await this.saveFile(p))) held.push(p);
    if (!held.length) return true;
    const names = held.map((p) => p.split("/").pop()).join(", ");
    if (!(await ask(`${names} also changed on disk after you started editing. Saving replaces those changes with yours.`,
      { title: "Save over newer versions?", kind: "warning", okLabel: "Save Anyway", cancelLabel: "Cancel" }))) return false;
    for (const p of held) await this.saveFile(p, true);
    return true;
  }

  private async saveCode(force = false): Promise<boolean> {
    const c = this.cur;
    if (!c || !this.view) return true;
    const view = this.view;
    if (!force) {
      // A change in the last moment (before the next check) counts too.
      const now = await invoke<string>("file_stamp", { path: c.path }).catch(() => "");
      if (now && this.stampPath === c.path && this.stamp && now !== this.stamp && !c.conflict) {
        this.stamp = now;
        c.conflict = true;
        this.conflictBar();
        return false;
      }
      if (c.conflict && !c.comparing && !(await ask(`${this.whoChanged(c.path) || "Another program"} changed ${c.name} after you started editing. Saving replaces those changes with yours.`,
        { title: "Save over the newer version?", kind: "warning", okLabel: "Save Anyway", cancelLabel: "Cancel" }))) return false;
    }
    if (this.cur !== c || this.view !== view) return false;
    const doc = view.state.doc;
    await snap(c.path, "before");
    await writeOwn(c.path, new TextEncoder().encode(doc.toString()));
    void snap(c.path, "saved").then(() => this.formatSaved(c, view));
    if (c.comparing) await this.endCompare(doc.toString());
    c.disk = doc;
    c.conflict = false;
    this.body.querySelector(".conflict-bar")?.remove();
    this.updateDirty();
    return true;
  }

  /** Run the project's formatter (if any, and allowed) on the saved file; returns its name. Set by the app. */
  formatter: (path: string) => Promise<string | null> = async () => null;
  /** After a save: format the file and take the result into the editor, keeping your place and undo. */
  private async formatSaved(c: Current, view: EditorView) {
    if (this.cur !== c || this.view !== view) return;
    // Our own write: the change on disk must not look like someone else's.
    dispatchEvent(new CustomEvent("fawn:writing", { detail: c.path }));
    try {
      if (!(await this.formatter(c.path))) return;
      const data = await invoke<FileContent>("read_text", { path: c.path }).catch(() => null);
      if (this.cur !== c || this.view !== view || !data || data.kind !== "text" || data.truncated) return;
      // You typed on meanwhile: leave your text alone (the file on disk is formatted).
      if (!view.state.doc.eq(c.disk)) return;
      const now = view.state.doc.toString(), next = data.content;
      if (next !== now) {
        let a = 0, b = 0;
        while (a < now.length && a < next.length && now[a] === next[a]) a++;
        while (b < now.length - a && b < next.length - a && now[now.length - 1 - b] === next[next.length - 1 - b]) b++;
        view.dispatch({ changes: { from: a, to: now.length - b, insert: next.slice(a, next.length - b) }, userEvent: "input.format" });
      }
      c.disk = view.state.doc;
      this.updateDirty();
    } finally { dispatchEvent(new CustomEvent("fawn:wrote", { detail: c.path })); }
  }

  /** The file changed on disk while you have unsaved edits: offer the three ways out. */
  private conflictBar() {
    const c = this.cur;
    if (!c || !this.view || c.comparing) return;
    this.body.querySelector(".conflict-bar")?.remove();
    const who = this.whoChanged(c.path);
    const bar = document.createElement("div");
    bar.className = "conflict-bar";
    const text = document.createElement("span");
    text.textContent = `${who || "Another program"} changed this file while you were editing it. Your edits are not saved yet.`;
    const btn = (label: string, title: string, run: () => void, primary = false) => {
      const b = document.createElement("button");
      b.textContent = label; b.title = title; b.onclick = run;
      if (primary) b.className = "primary";
      return b;
    };
    bar.append(text,
      btn("Reload", "Throw away your edits and show the new version", () => this.discard(c.path)),
      btn("Compare", "See both versions and choose per change", () => void this.compare(), true),
      btn("Keep Mine", "Keep editing your version; ⌘S then replaces the one on disk", () => { c.conflict = false; bar.remove(); }));
    this.body.prepend(bar);
  }

  private async compare() {
    const c = this.cur;
    if (!c || !this.view) return;
    const data = await invoke<FileContent>("read_text", { path: c.path }).catch(() => null);
    if (this.cur !== c || !this.view) return;
    if (!data || data.kind !== "text" || data.truncated) return message("The new version could not be read for comparing. Use Reload or Keep Mine.", { title: "Compare", kind: "error" });
    const x = await import("./editorx");
    const who = this.whoChanged(c.path);
    c.comparing = true;
    this.view.dispatch({ effects: [this.cmp.reconfigure(x.compareView(data.content, who ? `${who}'s` : "Theirs")), this.marks.reconfigure([])] });
    this.body.querySelector(".conflict-bar")?.remove();
    const bar = document.createElement("div");
    bar.className = "conflict-bar";
    const text = document.createElement("span");
    text.textContent = `Red is ${who ? `${who}'s version` : "the version on disk"}, green is yours. Choose for each change, then ⌘S saves the result.`;
    const done = document.createElement("button");
    done.textContent = "Done";
    done.title = "Stop comparing and keep the text as it is now";
    done.onclick = () => this.endCompare(data.content);
    const theirs = document.createElement("button");
    theirs.textContent = who ? `Use All of ${who}'s` : "Use the Version on Disk";
    theirs.onclick = () => this.discard(c.path);
    bar.append(text, theirs, done);
    this.body.prepend(bar);
  }

  /** Leave the comparison: what is on disk becomes the base, your text stays as edited. */
  private async endCompare(disk: string) {
    const c = this.cur;
    if (!c || !this.view) return;
    const x = await import("./editorx");
    c.comparing = false;
    c.conflict = false;
    c.disk = Text.of(disk.split(/\r\n?|\n/));
    this.view.dispatch({ effects: [this.cmp.reconfigure([]), this.marks.reconfigure(x.changeMarks())] });
    this.body.querySelector(".conflict-bar")?.remove();
    this.updateDirty();
  }

  /** Earlier versions of a file Fawn kept (history.rs), with a diff and Restore. */
  async showHistory(path: string, open: (p: string) => void) {
    const m = await import("./historypanel");
    const name = path.slice(path.lastIndexOf("/") + 1);
    await this.showCustom(`history:${path}`, `History of ${name}`, path, (host, alive) => m.buildHistory(host, path, {
      isDirty: (p) => this.isDirty(p), discard: (p) => this.discard(p), highlight, theme: PANEL_THEME, openFile: open,
    }, alive));
  }

  /** Functions, classes, headings… of the file in the editor, for ⌘⇧O. */
  async fileSymbols(): Promise<import("./editorplus").Sym[] | null> {
    if (!this.view || !this.viewIsFile) return null;
    const m = await import("./editorplus");
    return this.view ? m.symbols(this.view.state, /\.sql$/i.test(this.path ?? "")) : null;
  }
  jumpTo(pos: number) {
    const v = this.view;
    if (!v) return;
    const l = v.state.doc.lineAt(Math.min(pos, v.state.doc.length));
    v.dispatch({ selection: { anchor: l.from, head: l.to }, effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
    v.focus();
  }

  /** The project folder a file belongs to (set by the app), for Claude's context. */
  rootOf: (path: string) => string = (p) => p.slice(0, p.lastIndexOf("/"));

  /** ⌘K in the editor with text selected means Edit with Claude. */
  canInlineEdit(): boolean {
    const v = this.view;
    return !!v && !!this.cur && this.viewIsFile && v.hasFocus && !v.state.readOnly && !this.cur.comparing && !this.reviewing && !v.state.selection.main.empty;
  }
  private reviewing = false;
  async inlineEdit() {
    const c = this.cur, view = this.view;
    if (!c || !view || view.state.readOnly || c.comparing || this.reviewing) return;
    const [m, x] = await Promise.all([import("./inlineedit"), import("./editorx")]);
    if (this.cur !== c || this.view !== view) return;
    const root = this.rootOf(c.path);
    m.openEditBox({
      view, body: this.body, agent: "Claude", cwd: root,
      rel: c.path.startsWith(root + "/") ? c.path.slice(root.length + 1) : c.name,
      run: (prompt) => invoke<string>("claude_edit", { cwd: root, prompt }),
      cancel: () => void invoke("claude_edit_cancel"),
      review: (original) => {
        if (this.cur !== c || this.view !== view) return;
        this.reviewing = true;
        const end = () => {
          if (!this.reviewing || this.view !== view) return;
          this.reviewing = false;
          view.dispatch({ effects: [this.cmp.reconfigure([]), this.marks.reconfigure(x.changeMarks())] });
          this.body.querySelector(".review-bar")?.remove();
          void invoke<string | null>("git_head_text", { path: c.path }).then((head) => { if (this.view === view) view.dispatch({ effects: x.headEffect(head) }); }).catch(() => {});
          view.focus();
        };
        view.dispatch({ effects: [this.cmp.reconfigure(x.reviewView(original, end)), this.marks.reconfigure([])] });
        const bar = document.createElement("div");
        bar.className = "conflict-bar review-bar";
        const text = document.createElement("span");
        text.textContent = "Claude's change: red is what was there, green is new. Keep or undo each part, or all at once. Nothing is saved until ⌘S.";
        const undo = document.createElement("button");
        undo.textContent = "Undo All";
        undo.onclick = () => { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: original }, userEvent: "input.ai" }); end(); };
        const keep = document.createElement("button");
        keep.textContent = "Keep All";
        keep.className = "primary";
        keep.onclick = end;
        bar.append(text, undo, keep);
        this.body.prepend(bar);
      },
    });
  }

  /** The selected lines of the file on screen, for handing to an agent. */
  selection(): { path: string; from: number; to: number; text: string } | null {
    if (!this.view || !this.viewIsFile || !this.path?.startsWith("/")) return null;
    const st = this.view.state;
    const r = st.selection.main;
    // A selection ending at the start of a line does not include that line.
    const end = r.to > r.from && st.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to;
    return { path: this.path, from: st.doc.lineAt(r.from).number, to: st.doc.lineAt(end).number, text: r.empty ? "" : st.sliceDoc(r.from, r.to) };
  }

  private async code(text: string, name: string, my: number, line = 0, editable = false) {
    const desc = LanguageDescription.matchFilename(languages, /\.(twb|tds)$/i.test(name) ? "x.xml" : name);
    const lang = desc ? await desc.load().catch(() => null) : null;
    const path = this.path ?? "";
    const own = editable && this.viewIsFile && path.startsWith("/");
    const [x, fb, plus] = own ? await Promise.all([import("./editorx"), import("./formatbar"), import("./editorplus")]) : [null, null, null];
    const kind = MD.test(name) ? "md" : /\.txt$/i.test(name) ? "txt" : "code";
    // Text files read like a page (txtlook.ts); a file listing or a diff stays plain.
    const look = kind === "txt" && this.viewIsFile ? (await import("./txtlook")).txtLook((url) => void invoke("open_url", { url })) : null;
    if (my !== this.token) return;
    const draft = own ? this.drafts.get(path) : undefined;
    if (draft) this.drafts.delete(path);
    const state = draft?.state ?? EditorState.create({
      doc: text,
      extensions: [
        // The format bar goes first so its ⌘B / ⌘I win over the default keys.
        ...(fb ? [fb.formatBar({ kind, agent: () => this.agentName(), ask: () => this.onSendSelection(), toMarkdown: (cmd) => void this.toMarkdown(cmd), edit: kind === "txt" ? undefined : () => void this.inlineEdit() })] : []),
        ...(look ? [look] : [lineNumbers()]), this.marks.of(x ? x.changeMarks() : []), highlightSpecialChars(), drawSelection(), highlightSelectionMatches(),
        search({ top: true }), keymap.of([{ key: "Ctrl-g", preventDefault: true, run: gotoLine }, ...searchKeymap]),
        EditorState.allowMultipleSelections.of(true),
        // ⌥-click adds another cursor; ⌘D adds the next match of the selection.
        EditorView.clickAddsSelectionRange.of((e) => e.altKey),
        EditorView.lineWrapping, PANEL_THEME, syntaxHighlighting(highlight),
        ...(lang ? [lang] : []),
        keymap.of([{ key: "Mod-l", preventDefault: true, run: () => { this.onSendSelection(); return true; } }]),
        ...(editable ? [
          history(), indentOnInput(), bracketMatching(), closeBrackets(), this.cmp.of([]),
          ...(plus ? [plus.editorPlus({ code: kind === "code", sql: /\.sql$/i.test(name) })] : []),
          keymap.of([
            { key: "Mod-s", preventDefault: true, run: () => { void this.saveCode(); return true; } },
            ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab,
          ]),
          EditorView.updateListener.of((u) => { if (u.docChanged) this.updateDirty(); }),
        ] : [EditorState.readOnly.of(true)]),
      ],
    });
    this.view = new EditorView({ parent: this.body, state });
    if (own) {
      this.cur = { path, name, disk: draft?.disk ?? state.doc, conflict: draft?.conflict ?? false, dirty: false, comparing: false };
      this.updateDirty();
      if (draft?.conflict) this.conflictBar();
      else if (draft) void this.checkStamp();
      // A first version in the file history, so there is one from before any agent's edit.
      void invoke("history_snapshot", { path, source: "opened", onlyFirst: true }).catch(() => {});
      // The committed text, for the changed-line strip. Outside git there is no strip.
      void invoke<string | null>("git_head_text", { path }).then((head) => {
        if (this.cur?.path === path && this.view && x) this.view.dispatch({ effects: x.headEffect(head) });
      }).catch(() => {});
    }
    // Tableau workbooks and data sources: an outline of their fields and sheets above the XML.
    if (this.viewIsFile && /\.(twb|tds)$/i.test(name)) {
      const view = this.view;
      void import("./twb").then((m) => { if (my === this.token && this.view === view) m.mountOutline(this.body, view, /\.tds$/i.test(name)); });
    }
    if (line > 0 && line <= this.view.state.doc.lines) {
      const l = this.view.state.doc.line(line);
      this.view.dispatch({ selection: { anchor: l.from, head: l.to }, effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
    }
  }
}
