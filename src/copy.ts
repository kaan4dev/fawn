/**
 * Smart copy. Terminal UIs such as Claude Code hard-wrap long lines at the terminal
 * width and indent everything by a margin, so a plain copy of a long Python line comes
 * out broken over several lines with stray spaces. This rebuilds what was meant.
 */
export interface Row {
  /** Selected text of this screen row. */
  text: string;
  /** The terminal itself soft-wrapped this row onto the previous one. */
  wrapped: boolean;
  /** Length of the whole screen row, trailing blanks removed (not just the selected part). */
  full: number;
}

/** A row that fills the screen to (almost) the last column was most likely cut by the app. */
const EDGE = 2;

export function smartJoin(rows: Row[], cols: number): string {
  if (!rows.length) return "";
  const lines: string[] = [];
  let cur = "";
  let prev: Row | null = null;

  for (const r of rows) {
    if (prev === null) {
      cur = r.text;
    } else if (r.wrapped) {
      cur += r.text; // the terminal's own soft wrap: never a real line break
    } else if (prev.full >= cols - EDGE && r.text.trim() !== "") {
      // Hard-wrapped by the app at the right edge: continue the same line.
      // Keep a space only if one was actually there at the break.
      const gap = /\s$/.test(prev.text) ? " " : "";
      cur = cur.replace(/\s+$/, "") + gap + r.text.replace(/^\s+/, "");
    } else {
      lines.push(cur);
      cur = r.text;
    }
    prev = r;
  }
  lines.push(cur);

  const trimmed = lines.map((l) => l.replace(/\s+$/, ""));
  return dedent(trimmed).join("\n").replace(/^\n+|\n+$/g, "");
}

/** Remove the indentation every non-empty line shares (the UI's left margin). */
export function dedent(lines: string[]): string[] {
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return cut ? lines.map((l) => l.slice(Math.min(cut, l.match(/^ */)![0].length))) : lines;
}
