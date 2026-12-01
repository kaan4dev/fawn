import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { EditorView, lineNumbers, highlightSpecialChars, drawSelection, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { LanguageDescription, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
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
  text: "#e3e0db", dim: "#8e8c88", faint: "#686662",
  violet: "#b9a6dc", blue: "#8eaae6", cyan: "#86c3bf", sand: "#cdbf9f",
  orange: "#e2a27c", rose: "#e08b84", gold: "#e3c27f",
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
  ".cm-content": { padding: "16px 0 40px", caretColor: "#e3e0db", fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif", fontSize: "13px", lineHeight: "1.6" },
  ".cm-line": { padding: "0 20px" },
  ".cm-cursor": { borderLeftColor: "#e3e0db" },
});

const PANEL_THEME = EditorView.theme({
  "&": { color: C.text, backgroundColor: "transparent", height: "100%" },
  ".cm-scroller": { fontFamily: '"SF Mono", ui-monospace, Menlo, monospace', lineHeight: "1.65", letterSpacing: "-0.01em", fontSize: "var(--preview-font, 12px)" },
  ".cm-content": { padding: "12px 0 32px", caretColor: "#e3e0db" },
  ".cm-cursor": { borderLeftColor: "#e3e0db", borderLeftWidth: "2px" },
  ".cm-matchingBracket": { backgroundColor: "rgba(142, 170, 230, 0.25)", outline: "none" },
  ".cm-line": { padding: "0 20px 0 6px" },
  ".cm-gutters": { backgroundColor: "transparent", color: "#4f4e4b", border: "none", paddingLeft: "10px" },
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
    // Never throw away the user's own unsaved edits; the next save simply overwrites.
    if (this.editedPath || this.body.querySelector("[data-unsaved]")) return;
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
    this.token++;
    this.path = null;
    this.reset();
    this.nameEl.textContent = "No file selected";
    this.nameEl.classList.add("none");
    this.nameEl.title = "";
    this.actionBtns.forEach((b) => b.classList.add("hidden"));
    this.modeSeg.classList.add("hidden");
  }

  private reset() {
    this.view?.destroy();
    this.view = null;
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
  }

  /** A panel built by someone else (overview, git review, secrets…), shown like any preview. */
  async showCustom(key: string, title: string, tip: string, build: (host: HTMLElement, alive: () => boolean) => void | Promise<void>) {
    const my = ++this.token;
    this.editedPath = null;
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
    ++this.token;
    this.path = url;
    this.reset();
    this.head(url.replace(/^https?:\/\//, ""), url, false);
    const bar = document.createElement("div");
    bar.className = "web-bar";
    bar.innerHTML = `<button data-a="reload" title="Reload">Reload</button><button data-a="open" title="Open in your browser">Open in Browser</button>`;
    const frame = document.createElement("iframe");
    frame.className = "web";
    // No same-origin: the page can run its scripts but can never reach Fawn itself.
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-modals allow-downloads");
    frame.src = url;
    bar.onclick = (e) => {
      const a = (e.target as HTMLElement).dataset.a;
      if (a === "reload") frame.src = url;
      if (a === "open") invoke("open_url", { url });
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
  private blobUrl = "";

  async show(path: string, changed = false, keepMode = false, line = 0) {
    const my = ++this.token;
    this.editedPath = null;
    const name = path.split("/").pop() ?? path;
    if (!keepMode && path !== this.path) this.mode = "default";
    this.changed = changed;
    if (this.mode === "changes" && !changed) this.mode = "default";
    this.path = path;
    this.watch();
    void this.takeStamp(path);
    this.nameEl.textContent = name;
    this.nameEl.title = path;
    this.nameEl.classList.remove("none");
    this.actionBtns.forEach((b) => b.classList.remove("hidden"));
    // Segments: File (or Rendered/Source for Markdown) and Changes when git sees an edit.
    const segs: [string, string][] = MD.test(name) ? [["default", "Rendered"], ["source", "Source"]] : [["default", "File"]];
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
      if (this.blobUrl) URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }));
      const f = document.createElement("iframe");
      f.src = this.blobUrl;
      this.body.append(this.pdfBar(path), f);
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
      n.textContent = "Large file. Showing the first 2 MB.";
      this.body.appendChild(n);
    }

    if (MD.test(name) && this.mode !== "source") {
      const div = document.createElement("div");
      div.className = "md";
      // Sanitised: the webview can talk to the PTY, so untrusted HTML must never run.
      div.innerHTML = await safeHtml(await marked.parse(data.content));
      if (my !== this.token) return;
      neuterLinks(div, (url) => invoke("open_url", { url }));
      return this.body.appendChild(div);
    }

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

  /** Unsaved edits in the code editor: ask before they are thrown away. */
  private editedPath: string | null = null;
  async confirmLeave(): Promise<boolean> {
    if (!this.editedPath || !this.view) return true;
    const name = this.editedPath.split("/").pop();
    const save = await ask(`Save your changes to ${name}?`, { title: "Unsaved changes", kind: "warning", okLabel: "Save", cancelLabel: "Discard" });
    if (save) await this.saveCode();
    this.editedPath = null;
    return true;
  }

  private async saveCode() {
    if (!this.view || !this.editedPath) return;
    const path = this.editedPath;
    await writeOwn(path, new TextEncoder().encode(this.view.state.doc.toString()));
    this.editedPath = null;
    this.nameEl.textContent = path.split("/").pop() ?? path;
    this.nameEl.classList.remove("edited");
  }

  private async code(text: string, name: string, my: number, line = 0, editable = false) {
    const desc = LanguageDescription.matchFilename(languages, name);
    const lang = desc ? await desc.load().catch(() => null) : null;
    if (my !== this.token) return;
    this.view = new EditorView({
      parent: this.body,
      state: EditorState.create({
        doc: text,
        extensions: [
          lineNumbers(), highlightSpecialChars(), drawSelection(), highlightSelectionMatches(),
          search({ top: true }), keymap.of(searchKeymap),
          EditorView.lineWrapping, PANEL_THEME, syntaxHighlighting(highlight),
          ...(lang ? [lang] : []),
          ...(editable ? [
            history(), indentOnInput(), bracketMatching(), closeBrackets(),
            keymap.of([
              { key: "Mod-s", preventDefault: true, run: () => { void this.saveCode(); return true; } },
              ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab,
            ]),
            EditorView.updateListener.of((u) => {
              if (!u.docChanged || this.editedPath === this.path) return;
              this.editedPath = this.path;
              this.nameEl.textContent = "● " + name;
              this.nameEl.classList.add("edited");
              this.nameEl.title = "Edited. ⌘S saves.";
            }),
          ] : [EditorState.readOnly.of(true)]),
        ],
      }),
    });
    if (line > 0 && line <= this.view.state.doc.lines) {
      const l = this.view.state.doc.line(line);
      this.view.dispatch({ selection: { anchor: l.from, head: l.to }, effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
    }
  }
}
