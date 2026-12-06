/**
 * The small bar that floats above selected text in the editor: Markdown formatting (bold, italic,
 * headings, lists…) for Markdown files, and "ask the agent" / copy for every file.
 * The formatting commands are plain state commands, unit tested without a browser.
 */
import { EditorSelection, StateField, type EditorState, type Extension, type StateCommand, type Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin, showTooltip, keymap, type Tooltip } from "@codemirror/view";

type Target = { state: EditorState; dispatch: (tr: Transaction) => void };

/** Wrap each selection in `mark` (** for bold), or unwrap it when it already is. */
export function toggleWrap(mark: string): StateCommand {
  return ({ state, dispatch }: Target) => {
    const n = mark.length;
    const tr = state.changeByRange((r) => {
      if (state.sliceDoc(r.from - n, r.from) === mark && state.sliceDoc(r.to, r.to + n) === mark)
        return { changes: [{ from: r.from - n, to: r.from }, { from: r.to, to: r.to + n }], range: EditorSelection.range(r.from - n, r.to - n) };
      const text = state.sliceDoc(r.from, r.to);
      if (text.length >= 2 * n && text.startsWith(mark) && text.endsWith(mark))
        return { changes: { from: r.from, to: r.to, insert: text.slice(n, -n) }, range: EditorSelection.range(r.from, r.to - 2 * n) };
      // Spaces stay outside the marks: "**word **" is not bold in Markdown.
      const a = r.from + (text.length - text.trimStart().length), b = r.to - (text.length - text.trimEnd().length);
      if (a >= b) return { changes: { from: r.from, insert: mark + mark }, range: EditorSelection.cursor(r.from + n) };
      return { changes: [{ from: a, insert: mark }, { from: b, insert: mark }], range: EditorSelection.range(a + n, b + n) };
    });
    dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input.format" }));
    return true;
  };
}

const PREFIX = /^(#{1,6} |[-*+] |\d+[.)] |> )/;
export type LineKind = "h1" | "h2" | "ul" | "ol" | "quote";
const START: Record<LineKind, RegExp> = { h1: /^# /, h2: /^## /, ul: /^[-*+] /, ol: /^\d+[.)] /, quote: /^> / };

/** Make the selected lines a heading, list or quote, or plain text again when they already are. */
export function toggleLines(kind: LineKind): StateCommand {
  return ({ state, dispatch }: Target) => {
    const lines = new Set<number>();
    for (const r of state.selection.ranges) {
      const last = state.doc.lineAt(r.to > r.from && state.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to).number;
      for (let l = state.doc.lineAt(r.from).number; l <= last; l++) lines.add(l);
    }
    const list = [...lines].sort((a, b) => a - b).map((l) => state.doc.line(l)).filter((l) => l.text.trim() || lines.size === 1);
    const all = list.every((l) => START[kind].test(l.text));
    let i = 0;
    const changes = list.map((l) => {
      const old = PREFIX.exec(l.text)?.[0] ?? "";
      const next = all ? "" : kind === "h1" ? "# " : kind === "h2" ? "## " : kind === "ul" ? "- " : kind === "ol" ? `${++i}. ` : "> ";
      return { from: l.from, to: l.from + old.length, insert: next };
    });
    dispatch(state.update({ changes, scrollIntoView: true, userEvent: "input.format" }));
    return true;
  };
}

/** `code` for part of a line, a fenced block for whole lines. */
export const toggleCode: StateCommand = (t: Target) => {
  const r = t.state.selection.main;
  if (!t.state.sliceDoc(r.from, r.to).includes("\n")) return toggleWrap("`")(t);
  const a = t.state.doc.lineAt(r.from).from, b = t.state.doc.lineAt(r.to).to;
  t.dispatch(t.state.update({ changes: [{ from: a, insert: "```\n" }, { from: b, insert: "\n```" }], userEvent: "input.format" }));
  return true;
};

/** [text](url), with "url" selected so you can paste the address right away. */
export const makeLink: StateCommand = ({ state, dispatch }: Target) => {
  const r = state.selection.main;
  const text = state.sliceDoc(r.from, r.to) || "text";
  const insert = `[${text}](url)`;
  const at = r.from + text.length + 3;
  dispatch(state.update({ changes: { from: r.from, to: r.to, insert }, selection: EditorSelection.range(at, at + 3), userEvent: "input.format" }));
  return true;
};

const svg = (d: string) => `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  link: svg('<path d="M6.5 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.7.7"/><path d="M9.5 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.7-.7"/>'),
  ul: svg('<path d="M6 4h7M6 8h7M6 12h7"/><circle cx="3" cy="4" r=".6" fill="currentColor"/><circle cx="3" cy="8" r=".6" fill="currentColor"/><circle cx="3" cy="12" r=".6" fill="currentColor"/>'),
  ol: svg('<path d="M7 4h6M7 8h6M7 12h6"/><path d="M2.5 3l1-.5V6M2.3 9.2c.3-.6 1.6-.6 1.6.3 0 .7-1.6 1.4-1.6 2h1.7" stroke-width="1.1"/>'),
  quote: svg('<path d="M3 4v8M6 5h7M6 8h7M6 11h4"/>'),
  code: svg('<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'),
  edit: svg('<path d="M8 2.5l1.2 3.3 3.3 1.2-3.3 1.2L8 11.5 6.8 8.2 3.5 7l3.3-1.2z"/><path d="M12.5 11v3M11 12.5h3"/>'),
  ask: svg('<path d="M3 3.5h10v6.5H7l-3 2.5V10H3z"/>'),
  copy: svg('<rect x="5" y="5" width="8" height="8" rx="1.5"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/>'),
};

export interface BarOptions {
  /** "md": formatting applies; "txt": formatting first offers to turn the file into Markdown; "code": no formatting. */
  kind: "md" | "txt" | "code";
  /** "Claude", "Codex" or "" when the project has no agent running. */
  agent: () => string;
  ask: () => void;
  /** For "txt": turn the file into Markdown, then run `then` on the new editor. */
  toMarkdown: (then: StateCommand) => void;
  /** Edit with Claude (⌘K): absent where it cannot work. */
  edit?: () => void;
}

/**
 * The bar's buttons. `format` gets each formatting command; the editor runs it on itself, the
 * rendered Markdown view first switches to the source. Styled in styles.css (.cm-seltools).
 */
export function barDom(kind: "md" | "txt" | "code", agent: string, format: (cmd: StateCommand) => void, ask: () => void, copy: () => void, edit?: () => void): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-seltools";
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", "Format the selection");
  const btn = (html: string, title: string, act: () => void, cls = "") => {
    const b = document.createElement("button");
    b.innerHTML = html;
    b.title = title;
    b.setAttribute("aria-label", title.split(" (")[0].split(". ")[0]);
    if (cls) b.className = cls;
    // mousedown, not click: the editor keeps its focus and its selection.
    b.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); act(); };
    dom.appendChild(b);
  };
  const gap = () => dom.appendChild(Object.assign(document.createElement("span"), { className: "sep" }));
  if (kind !== "code") {
    const tip = kind === "txt" ? ". Turns this file into Markdown first" : "";
    btn("<b>B</b>", `Bold (⌘B)${tip}`, () => format(toggleWrap("**")), "fmt");
    btn("<i>I</i>", `Italic (⌘I)${tip}`, () => format(toggleWrap("_")), "fmt");
    btn("<s>S</s>", `Strikethrough${tip}`, () => format(toggleWrap("~~")), "fmt");
    btn(ICON.code, `Code${tip}`, () => format(toggleCode));
    btn(ICON.link, `Link${tip}`, () => format(makeLink));
    gap();
    btn("H1", `Heading${tip}`, () => format(toggleLines("h1")), "fmt small");
    btn("H2", `Subheading${tip}`, () => format(toggleLines("h2")), "fmt small");
    btn(ICON.ul, `Bulleted list${tip}`, () => format(toggleLines("ul")));
    btn(ICON.ol, `Numbered list${tip}`, () => format(toggleLines("ol")));
    btn(ICON.quote, `Quote${tip}`, () => format(toggleLines("quote")));
    gap();
  }
  if (edit) btn(`${ICON.edit}<span>Edit</span>`, "Tell Claude what to change in the selection; you keep or undo the result (⌘K)", edit, "wide");
  btn(`${ICON.ask}<span>${agent ? `Ask ${agent}` : "Ask"}</span>`, `Type the file, the line numbers and this text into ${agent || "the agent"} (⌘L); you add the question`, ask, "wide");
  btn(ICON.copy, "Copy (⌘C)", copy);
  return dom;
}

export function formatBar(o: BarOptions): Extension {
  const run = (cmd: StateCommand) => (view: EditorView) => {
    if (o.kind === "txt") { o.toMarkdown(cmd); return true; }
    cmd(view);
    view.focus();
    return true;
  };
  const build = (view: EditorView) => ({
    dom: barDom(o.kind, o.agent(), (cmd) => run(cmd)(view), o.ask, () => {
      const r = view.state.selection.main;
      void navigator.clipboard.writeText(view.state.sliceDoc(r.from, r.to));
    }, o.edit),
  });

  const field = StateField.define<readonly Tooltip[]>({
    create: () => [],
    update(tips, tr) {
      if (!tr.docChanged && !tr.selection) return tips;
      const r = tr.state.selection.main;
      if (r.empty) return [];
      return [{ pos: Math.min(r.from, r.to), above: true, strictSide: false, arrow: false, create: build }];
    },
    provide: (f) => showTooltip.computeN([f], (s) => s.field(f)),
  });

  // Hidden while the mouse is still selecting, so it does not jump around under the pointer.
  const selecting = ViewPlugin.fromClass(class {
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("mousedown", this.down);
    }
    down = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest(".cm-seltools")) return;
      this.view.dom.classList.add("cm-selecting");
      addEventListener("mouseup", this.up, { once: true });
    };
    up = () => this.view.dom.classList.remove("cm-selecting");
    destroy() { this.view.dom.removeEventListener("mousedown", this.down); removeEventListener("mouseup", this.up); }
  });

  return [
    field, selecting,
    keymap.of(o.kind === "code" ? [] : [
      { key: "Mod-b", preventDefault: true, run: run(toggleWrap("**")) },
      { key: "Mod-i", preventDefault: true, run: run(toggleWrap("_")) },
    ]),
    EditorView.theme({
      ".cm-tooltip.cm-tooltip-above:has(.cm-seltools)": { border: "none", background: "transparent" },
      ".cm-seltools": { marginBottom: "6px" },
      "&.cm-selecting .cm-seltools, &:not(.cm-focused) .cm-seltools": { display: "none" },
    }),
  ];
}
