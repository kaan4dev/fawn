import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { EditorView, lineNumbers, highlightSpecialChars, drawSelection, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { LanguageDescription, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { marked } from "marked";
import DOMPurify from "dompurify";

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

const PANEL_THEME = EditorView.theme({
  "&": { color: C.text, backgroundColor: "transparent", fontSize: "12px", height: "100%" },
  ".cm-scroller": { fontFamily: '"SF Mono", ui-monospace, Menlo, monospace', lineHeight: "1.65", letterSpacing: "-0.01em" },
  ".cm-content": { padding: "12px 0 32px", caretColor: "transparent" },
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

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|heic|avif|tiff?)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm)$/i;
const AUDIO = /\.(mp3|wav|m4a|aac|flac|ogg)$/i;
const PDF = /\.pdf$/i;
const MD = /\.(md|markdown|mdx)$/i;

export function humanSize(n: number): string {
  if (n < 1024) return n + " B";
  const u = ["KB", "MB", "GB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + " " + u[i];
}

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
    modeSeg.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-mode]");
      if (!b || !this.path) return;
      this.mode = b.dataset.mode as typeof this.mode;
      this.show(this.path, this.changed, true);
    });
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

  async show(path: string, changed = false, keepMode = false) {
    const my = ++this.token;
    const name = path.split("/").pop() ?? path;
    if (!keepMode && path !== this.path) this.mode = "default";
    this.changed = changed;
    if (this.mode === "changes" && !changed) this.mode = "default";
    this.path = path;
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
      return this.code(diff, "x.diff", my);
    }

    const src = () => convertFileSrc(path);
    if (IMAGE.test(name)) {
      this.reset();
      const img = document.createElement("img");
      img.src = src();
      img.onerror = () => { if (my === this.token) { this.reset(); this.msg("This image format can’t be previewed. Open it in its default app."); } };
      return this.body.appendChild(img);
    }
    if (VIDEO.test(name) || AUDIO.test(name)) {
      this.reset();
      const m = document.createElement(VIDEO.test(name) ? "video" : "audio");
      m.src = src(); m.controls = true;
      return this.body.appendChild(m);
    }
    if (PDF.test(name)) {
      this.reset();
      const f = document.createElement("iframe");
      f.src = src();
      return this.body.appendChild(f);
    }

    let data: FileContent;
    try { data = await invoke<FileContent>("read_text", { path }); }
    catch (e) { if (my === this.token) { this.reset(); this.msg(String(e)); } return; }
    if (my !== this.token) return;
    this.reset();

    if (data.kind === "binary") return this.msg(`Binary file, ${humanSize(data.size)}. Open it in its default app to view it.`);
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
      div.innerHTML = DOMPurify.sanitize(await marked.parse(data.content));
      div.querySelectorAll("a").forEach((a) => a.addEventListener("click", (e) => e.preventDefault()));
      return this.body.appendChild(div);
    }

    return this.code(data.content, name, my);
  }

  private async code(text: string, name: string, my: number) {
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
          EditorState.readOnly.of(true), ...(lang ? [lang] : []),
        ],
      }),
    });
  }
}
