/**
 * Plain text files (.txt) shown as a page to read, not as code: a text face, a comfortable
 * measure, and the structure people type by hand (titles, underlines, bullets, numbered steps,
 * quotes, rules, links) given some shape. Still the same editor: everything stays editable.
 * Lines laid out with spaces (columns, tables, box drawing) keep the monospaced face.
 */
import { EditorView, Decoration, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, type Extension, type Line } from "@codemirror/state";

/** What a line of plain text is, from its own text and its neighbours. Exported for tests. */
export function lineKind(text: string, prev: string, next: string): string {
  const t = text.trim();
  if (!t) return "";
  if (/^([-=_*~#])\1{2,}$/.test(t.replace(/\s/g, ""))) return prev.trim() ? "underline" : "rule";
  if (/^#{1,3}\s+\S/.test(t)) return "h";
  // "Title" followed by ===== or -----
  if (/^[=\-]{3,}\s*$/.test(next) && t.length <= 90) return "h";
  if (/^\s*([-*•–·▪◦]|\d{1,3}[.)]|[a-zA-Z][.)])\s+\S/.test(text)) return "li";
  if (/^>\s?/.test(t)) return "quote";
  if (/\t|\S {3,}\S|[│┃─━┌┐└┘├┤┬┴┼╔╗╚╝║═]|^ {4,}\S/.test(text)) return "pre";
  // SHORT LINE IN CAPITALS, or a short line ending in a colon before a list: a heading.
  if (t.length <= 60 && t === t.toLocaleUpperCase("tr") && /\p{Lu}{3,}/u.test(t) && !/[.!?,;]$/.test(t)) return "h";
  if (t.length <= 60 && /:$/.test(t) && /^\s*([-*•–]|\d{1,3}[.)])\s/.test(next)) return "lead";
  return "";
}

const deco = Object.fromEntries(["h", "underline", "rule", "li", "quote", "pre", "lead"].map((k) => [k, Decoration.line({ class: `cm-txt-${k}` })]));
const url = Decoration.mark({ class: "cm-txt-url" });
const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/g;

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const text = (l: Line | null) => (l ? l.text : "");
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      const prev = line.number > 1 ? doc.line(line.number - 1) : null;
      const next = line.number < doc.lines ? doc.line(line.number + 1) : null;
      const k = lineKind(line.text, text(prev), text(next));
      if (k) b.add(line.from, line.from, deco[k]);
      for (const m of line.text.matchAll(URL_RE)) b.add(line.from + m.index!, line.from + m.index! + m[0].length, url);
      pos = line.to + 1;
    }
  }
  return b.finish();
}

const plugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = build(view); }
  update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged) this.decorations = build(u.view); }
}, { decorations: (v) => v.decorations });

const theme = EditorView.theme({
  "&": { fontFamily: "var(--sans)" },
  ".cm-scroller": { fontFamily: "var(--sans)", lineHeight: "1.7" },
  ".cm-content": { maxWidth: "70ch", margin: "0 auto", padding: "22px 28px 60px", fontSize: "calc(var(--preview-font, 13px) + 1px)", color: "#dcdad5" },
  ".cm-line": { padding: "0" },
  ".cm-txt-h": { fontWeight: "650", color: "var(--text)", fontSize: "1.12em", paddingTop: "0.6em !important" },
  ".cm-txt-lead": { fontWeight: "600", color: "var(--text)" },
  ".cm-txt-underline, .cm-txt-rule": { color: "var(--faint)", fontSize: "0.7em", letterSpacing: "0.1em", overflow: "hidden" },
  ".cm-txt-li": { paddingLeft: "1.4em !important", textIndent: "-1.4em" },
  ".cm-txt-quote": { borderLeft: "2px solid var(--hair)", paddingLeft: "12px !important", color: "var(--muted)" },
  ".cm-txt-pre": { fontFamily: "var(--mono)", fontSize: "0.88em", lineHeight: "1.55", whiteSpace: "pre", overflowX: "auto" },
  ".cm-txt-url": { color: "var(--focus)", textDecoration: "underline", textDecorationColor: "rgba(159,179,255,.35)" },
});

/** ⌘-click a link in a text file opens it. */
const links = (open: (url: string) => void) => EditorView.domEventHandlers({
  click(e) {
    if (!e.metaKey) return false;
    const t = (e.target as HTMLElement).closest(".cm-txt-url");
    if (!t?.textContent) return false;
    e.preventDefault();
    open(t.textContent);
    return true;
  },
});

export function txtLook(openUrl: (url: string) => void): Extension {
  return [theme, plugin, links(openUrl), EditorView.contentAttributes.of({ class: "cm-txt" })];
}
