/**
 * The quiet parts of a code editor: folding, faint indent guides, completion, a one-line header
 * that says which function you are in, and the file's symbols for ⌘⇧O. Nothing here takes
 * screen space until it has something to say. Loaded with the editor.
 */
import { EditorState, type Extension, RangeSetBuilder } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, type DecorationSet, type ViewUpdate, keymap } from "@codemirror/view";
import { foldGutter, foldKeymap, codeFolding, syntaxTree, ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { autocompletion, completeAnyWord, completionKeymap } from "@codemirror/autocomplete";
import type { SyntaxNode } from "@lezer/common";

export interface Sym { name: string; kind: string; from: number; line: number; depth: number }

/** Definition nodes, per language grammar, and the kind shown for them. */
const DEFS: Record<string, string> = {
  FunctionDefinition: "function", ClassDefinition: "class", // Python
  FunctionDeclaration: "function", ClassDeclaration: "class", MethodDeclaration: "method", // JS/TS, Java
  InterfaceDeclaration: "interface", TypeAliasDeclaration: "type", EnumDeclaration: "enum",
  FunctionItem: "function", StructItem: "struct", EnumItem: "enum", TraitItem: "trait", ImplItem: "impl", // Rust
  FuncDecl: "function", MethodDecl: "method", TypeSpec: "type", // Go
};
const NAMES = new Set(["VariableName", "VariableDefinition", "PropertyDefinition", "TypeDefinition", "BoundIdentifier", "DefName", "TypeIdentifier", "Identifier", "FieldName"]);
const HEADING = /^(ATX|Setext)Heading(\d)$/;

function nameOf(node: SyntaxNode, state: EditorState): string {
  for (let c = node.firstChild; c; c = c.nextSibling) if (NAMES.has(c.name)) return state.sliceDoc(c.from, c.to);
  // `const f = () => …` and the like: the declaration's first name.
  return "";
}

/** SQL has no definitions in its grammar: tables, views, functions and CTEs by pattern. */
function sqlSymbols(state: EditorState): Sym[] {
  const text = state.doc.toString();
  const out: Sym[] = [];
  const add = (name: string, kind: string, at: number) => out.push({ name: name.replace(/["`[\]]/g, ""), kind, from: at, line: state.doc.lineAt(at).number, depth: 0 });
  for (const m of text.matchAll(/\b(?:create|alter)\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(table|view|materialized\s+view|function|procedure|index)\s+(?:if\s+not\s+exists\s+)?([\w."`[\]]+)/gi)) add(m[2], m[1].toLowerCase().replace(/\s+/g, " "), m.index!);
  for (const m of text.matchAll(/(?:\bwith\s+(?:recursive\s+)?|,\s*)([A-Za-z_]\w*)\s*(?:\([^()]*\)\s*)?as\s*(?:not\s+)?(?:materialized\s*)?\(/gi)) add(m[1], "cte", m.index! + m[0].indexOf(m[1]));
  return out.sort((a, b) => a.from - b.from);
}

/** The file's functions, classes, headings…, in order, with nesting depth. Unit tested. */
export function symbols(state: EditorState, sql = false): Sym[] {
  if (sql) return sqlSymbols(state);
  const tree = ensureSyntaxTree(state, state.doc.length, 400) ?? syntaxTree(state);
  const out: Sym[] = [];
  const stack: number[] = [];
  tree.iterate({
    enter: (n) => {
      const h = HEADING.exec(n.name);
      if (h) {
        const text = state.sliceDoc(n.from, n.to).split("\n")[0].replace(/^#+\s*/, "").replace(/\s*#*\s*$/, "");
        if (text) out.push({ name: text, kind: `h${h[2]}`, from: n.from, line: state.doc.lineAt(n.from).number, depth: Number(h[2]) - 1 });
        return false;
      }
      const kind = DEFS[n.name];
      if (!kind) return;
      while (stack.length && stack[stack.length - 1] <= n.from) stack.pop();
      const name = nameOf(n.node, state);
      if (name) out.push({ name, kind, from: n.from, line: state.doc.lineAt(n.from).number, depth: stack.length });
      stack.push(n.to);
    },
  });
  return out;
}

/** Faint vertical lines at each indent level of code. */
function indentGuides(): Extension {
  const deco = (view: EditorView): DecorationSet => {
    const b = new RangeSetBuilder<Decoration>();
    const unit = Math.max(1, view.state.facet(indentUnit).replace(/\t/g, "    ").length);
    const tab = view.state.tabSize;
    for (const { from, to } of view.visibleRanges) {
      let last = 0;
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos);
        const m = /^[ \t]*/.exec(line.text)![0];
        let cols = 0;
        for (const ch of m) cols = ch === "\t" ? cols + tab - (cols % tab) : cols + 1;
        // Blank lines continue the guides of the block they are in.
        const levels = line.text.trim() ? Math.floor(cols / unit) : last;
        if (line.text.trim()) last = levels;
        if (levels > 0) b.add(line.from, line.from, Decoration.line({ attributes: { style: `--ig:${levels * unit}ch;--iu:${unit}ch`, class: "cm-ig" } }));
        pos = line.to + 1;
      }
    }
    return b.finish();
  };
  return [
    ViewPlugin.fromClass(class {
      decorations: DecorationSet;
      constructor(v: EditorView) { this.decorations = deco(v); }
      update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged) this.decorations = deco(u.view); }
    }, { decorations: (v) => v.decorations }),
    EditorView.theme({
      ".cm-line.cm-ig": {
        backgroundImage: "repeating-linear-gradient(to right, rgba(255,255,255,.055) 0 1px, transparent 1px var(--iu))",
        backgroundSize: "var(--ig) 100%", backgroundRepeat: "no-repeat", backgroundPosition: "6px 0",
      },
    }),
  ];
}

/** "In def load_rows(…)": shown at the top while that definition's first line is scrolled away. */
function stickyHeader(sql: boolean): Extension {
  return ViewPlugin.fromClass(class {
    dom: HTMLElement;
    raf = 0;
    constructor(readonly view: EditorView) {
      this.dom = document.createElement("div");
      this.dom.className = "cm-sticky";
      this.dom.setAttribute("aria-hidden", "true");
      this.dom.onmousedown = (e) => { e.preventDefault(); const at = Number(this.dom.dataset.at); if (Number.isFinite(at)) view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start", yMargin: 40 }) }); view.focus(); };
      view.dom.appendChild(this.dom);
      view.scrollDOM.addEventListener("scroll", this.soon, { passive: true });
      this.soon();
    }
    soon = () => { clearTimeout(this.raf); this.raf = window.setTimeout(() => this.draw(), 30); };
    update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged || u.geometryChanged) this.soon(); }
    draw() {
      const { view } = this;
      // The first line under the header itself (it covers about one line).
      const top = view.lineBlockAtHeight(view.scrollDOM.getBoundingClientRect().top - view.documentTop + view.defaultLineHeight + 2);
      let label = "", at = -1;
      if (top.from > 0) {
        if (sql) {
          const s = symbols(view.state, true).filter((x) => x.from < top.from).pop();
          if (s) { label = view.state.doc.lineAt(s.from).text.trim(); at = s.from; }
        } else {
          const parts: string[] = [];
          for (let n: SyntaxNode | null = syntaxTree(view.state).resolveInner(top.from, 1); n; n = n.parent) {
            if (DEFS[n.name] && n.from < top.from) { const l = view.state.doc.lineAt(n.from); parts.unshift(l.text.trim()); if (at < 0) at = n.from; }
          }
          label = parts.slice(-2).join("  ›  ");
        }
      }
      this.dom.textContent = label.length > 160 ? label.slice(0, 159) + "…" : label;
      this.dom.dataset.at = String(at);
      this.dom.style.left = `${view.scrollDOM.querySelector(".cm-gutters")?.getBoundingClientRect().width ?? 0}px`;
      this.dom.classList.toggle("on", !!label);
    }
    destroy() { clearTimeout(this.raf); this.view.scrollDOM.removeEventListener("scroll", this.soon); this.dom.remove(); }
  });
}

/** Everything above, for an editable file. `sql`: the file is SQL (symbols by pattern). */
export function editorPlus(opts: { code: boolean; sql: boolean }): Extension {
  return [
    codeFolding({ placeholderText: "…" }),
    foldGutter({ markerDOM: (open) => { const s = document.createElement("span"); s.className = "cm-foldmark"; s.textContent = open ? "⌄" : "›"; return s; } }),
    keymap.of([...foldKeymap, ...completionKeymap]),
    autocompletion({ activateOnTyping: true, icons: false, maxRenderedOptions: 30 }),
    // Words already in the file, besides what the language itself offers.
    EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
    ...(opts.code ? [indentGuides(), stickyHeader(opts.sql)] : []),
    EditorView.theme({
      ".cm-foldGutter .cm-gutterElement": { color: "transparent", cursor: "pointer", padding: "0 2px", fontSize: "12px", transition: "color .12s" },
      ".cm-gutters:hover .cm-foldGutter .cm-gutterElement": { color: "#5d5c59" },
      ".cm-foldGutter .cm-gutterElement:hover": { color: "#e7e5e1 !important" },
      ".cm-foldPlaceholder": { background: "rgba(255,255,255,.07)", border: "none", color: "#8e8c88", padding: "0 6px", borderRadius: "4px", margin: "0 4px" },
      ".cm-tooltip.cm-tooltip-autocomplete": { background: "#26272c", border: "none", borderRadius: "8px", boxShadow: "0 0 0 1px rgba(255,255,255,.1), 0 10px 28px rgba(0,0,0,.45)", overflow: "hidden" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "12px", maxHeight: "14em" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 10px !important", color: "#c9c6c1" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "rgba(255,255,255,.1)", color: "#e7e5e1" },
      ".cm-completionDetail": { color: "#5d5c59", fontStyle: "normal", marginLeft: "1em" },
      ".cm-completionMatchedText": { textDecoration: "none", color: "#e7e5e1", fontWeight: "600" },
      ".cm-sticky": { position: "absolute", top: "0", right: "0", zIndex: "3", padding: "2px 12px", font: "11.5px var(--mono)", color: "#8e8c88", background: "var(--panel, #1c1d21)", borderBottom: "1px solid rgba(255,255,255,.06)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", cursor: "pointer", display: "none" },
      ".cm-sticky.on": { display: "block" },
      ".cm-matchingBracket": { backgroundColor: "rgba(255,255,255,.1) !important", outline: "none", color: "inherit !important" },
      ".cm-nonmatchingBracket": { backgroundColor: "transparent !important", color: "inherit !important" },
    }),
  ];
}
