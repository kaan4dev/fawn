/**
 * Editor extras for files in the preview: a thin strip next to the line numbers that shows what
 * changed since the last commit, and the side-by-side-in-one view used to compare your unsaved
 * edits with a newer version on disk. Loaded with the code editor, only when a file opens.
 */
import { StateField, StateEffect, RangeSet, RangeSetBuilder, Text, type Extension } from "@codemirror/state";
import { gutter, GutterMarker, ViewPlugin, EditorView, type ViewUpdate } from "@codemirror/view";
import { Chunk, unifiedMergeView, getChunks } from "@codemirror/merge";

type Kind = "add" | "mod" | "del";
class ChangeMark extends GutterMarker {
  constructor(readonly kind: Kind) { super(); this.elementClass = "cm-chg-" + kind; }
  eq(o: GutterMarker) { return o instanceof ChangeMark && o.kind === this.kind; }
}
const MARK = { add: new ChangeMark("add"), mod: new ChangeMark("mod"), del: new ChangeMark("del") };

/** Where each kind of mark goes, for a committed text `head` and the editor's `doc`. Unit tested. */
export function changedLines(head: Text, doc: Text): { line: number; kind: Kind }[] {
  const out: { line: number; kind: Kind }[] = [];
  for (const c of Chunk.build(head, doc)) {
    if (c.fromB === c.toB) {
      out.push({ line: doc.lineAt(Math.min(c.fromB, doc.length)).number, kind: "del" });
      continue;
    }
    const kind: Kind = c.fromA === c.toA ? "add" : "mod";
    const first = doc.lineAt(c.fromB).number, last = doc.lineAt(Math.min(c.endB, doc.length)).number;
    for (let n = first; n <= last; n++) out.push({ line: n, kind });
  }
  return out;
}

const setHead = StateEffect.define<Text | null>();
const setMarks = StateEffect.define<RangeSet<GutterMarker>>();

const headField = StateField.define<Text | null>({
  create: () => null,
  update: (v, tr) => tr.effects.reduce((acc, e) => (e.is(setHead) ? e.value : acc), v),
});
const marksField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    return tr.docChanged ? v.map(tr.changes) : v;
  },
});

const recompute = ViewPlugin.fromClass(class {
  timer = 0;
  constructor(readonly view: EditorView) {}
  update(u: ViewUpdate) {
    if (u.docChanged || u.transactions.some((t) => t.effects.some((e) => e.is(setHead)))) this.schedule();
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      const { state } = this.view;
      const head = state.field(headField);
      const b = new RangeSetBuilder<GutterMarker>();
      // A file that is all new (not committed yet) is one long green strip: say nothing instead.
      if (head && head.length) {
        let last = 0;
        for (const { line, kind } of changedLines(head, state.doc)) {
          if (line <= last) continue;
          last = line;
          const at = state.doc.line(line).from;
          b.add(at, at, MARK[kind]);
        }
      }
      this.view.dispatch({ effects: setMarks.of(b.finish()) });
    }, 250);
  }
  destroy() { clearTimeout(this.timer); }
});

/** The strip itself. Feed it the committed text with `headEffect`. */
export function changeMarks(): Extension {
  return [
    headField, marksField, recompute,
    gutter({ class: "cm-changes", markers: (v) => v.state.field(marksField) }),
    EditorView.theme({
      ".cm-changes .cm-gutterElement": { width: "3px", marginRight: "6px" },
      ".cm-chg-add": { background: "#7fae6f" },
      ".cm-chg-mod": { background: "#7c9bd6" },
      ".cm-chg-del": { background: "linear-gradient(to bottom, transparent 70%, #d07a72 70%)" },
    }),
  ];
}
export const headEffect = (text: string | null) => setHead.of(text === null ? null : Text.of(text.split(/\r\n?|\n/)));

/**
 * Your unsaved text against what is on disk now, in one editor: their lines in red above yours
 * in green, with a choice for each change.
 */
export function compareView(disk: string, theirs: string): Extension {
  return [
    unifiedMergeView({
      original: disk,
      gutter: false,
      syntaxHighlightDeletions: true,
      mergeControls: (type, action) => {
        const b = document.createElement("button");
        b.className = "cm-merge-" + type;
        b.textContent = type === "accept" ? "Keep Mine" : `Use ${theirs}`;
        b.onmousedown = action;
        return b;
      },
    }),
    EditorView.theme({
      ".cm-changedLine": { backgroundColor: "rgba(127, 174, 111, 0.12) !important" },
      ".cm-changedText": { background: "rgba(127, 174, 111, 0.3) !important" },
      ".cm-deletedChunk": { backgroundColor: "rgba(208, 122, 114, 0.12)", paddingLeft: "6px" },
      ".cm-deletedChunk .cm-deletedText": { background: "rgba(208, 122, 114, 0.3)" },
      ".cm-chunkButtons": { display: "flex", gap: "6px", padding: "2px 0" },
      ".cm-chunkButtons button": { font: "500 11px -apple-system, sans-serif", padding: "2px 8px", borderRadius: "5px", border: "none", cursor: "pointer", backgroundColor: "#2b2c31", color: "#e3e0db" },
      ".cm-chunkButtons button:hover": { backgroundColor: "#3a3b41" },
    }),
  ];
}

/**
 * What Claude changed, in the editor: the old lines in red above the new ones in green, with
 * Keep and Undo for each change. `original` is the whole text before the edit.
 */
export function reviewView(original: string, onResolved: () => void): Extension {
  return [
    // Every change kept or undone: the review is over.
    EditorView.updateListener.of((u) => { if (u.docChanged && getChunks(u.state)?.chunks.length === 0) setTimeout(onResolved, 0); }),
    unifiedMergeView({
      original,
      gutter: false,
      syntaxHighlightDeletions: true,
      mergeControls: (type, action) => {
        const b = document.createElement("button");
        b.className = "cm-merge-" + type;
        b.textContent = type === "accept" ? "Keep" : "Undo";
        b.onmousedown = action;
        return b;
      },
    }),
    EditorView.theme({
      ".cm-changedLine": { backgroundColor: "rgba(127, 174, 111, 0.12) !important" },
      ".cm-changedText": { background: "rgba(127, 174, 111, 0.3) !important" },
      ".cm-deletedChunk": { backgroundColor: "rgba(208, 122, 114, 0.12)", paddingLeft: "6px" },
      ".cm-deletedChunk .cm-deletedText": { background: "rgba(208, 122, 114, 0.3)" },
      ".cm-chunkButtons": { display: "flex", gap: "6px", padding: "2px 0" },
      ".cm-chunkButtons button": { font: "500 11px -apple-system, sans-serif", padding: "2px 8px", borderRadius: "5px", border: "none", cursor: "pointer", backgroundColor: "#2b2c31", color: "#e3e0db" },
      ".cm-chunkButtons button:hover": { backgroundColor: "#3a3b41" },
    }),
  ];
}
