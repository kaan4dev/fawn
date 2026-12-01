/** Pure spreadsheet helpers: references, number formats, theme colours. Unit tested. */
import { colName } from "./sheet";

/** "A" → 0, "Z" → 25, "AA" → 26. */
export function colIndex(name: string): number {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Parse common English and European decimal/grouping separators. */
export function parseNumber(t: string): number | null {
  const s = t.replace(/\s/g, "");
  if (!/^[-+]?[\d.,]+$/.test(s) || !/\d/.test(s)) return null;
  let norm = s;
  if (s.includes(",") && s.includes(".")) norm = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (s.includes(",")) norm = /,\d{3}$/.test(s) && !/^[-+]?0,/.test(s) && ((s.match(/,/g) ?? []).length > 1 || s.length > 5) ? s.replace(/,/g, "") : s.replace(",", ".");
  else if ((s.match(/\./g) ?? []).length > 1) norm = s.replace(/\./g, "");
  const n = Number(norm);
  return Number.isFinite(n) ? n : null;
}

/** Shift relative formula cell references while preserving quoted text and absolute parts. */
export function shiftFormula(f: string, dr: number, dc: number): string {
  return f.replace(/("[^"]*")|(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(])/g, (m, str, cAbs, col, rAbs, row) => {
    if (str) return m;
    const c = cAbs ? col : colName(Math.max(0, colIndex(col) + dc));
    const r = rAbs ? row : String(Math.max(1, Number(row) + dr));
    return `${cAbs}${c}${rAbs}${r}`;
  });
}

/** "B12" or "$B$12" → { r: 12, c: 2 } (1-based); anything else → null. */
export function parseRef(ref: string): { r: number; c: number } | null {
  const m = ref.trim().toUpperCase().match(/^\$?([A-Z]{1,3})\$?(\d{1,7})$/);
  if (!m) return null;
  const c = colIndex(m[1]) + 1, r = Number(m[2]);
  return r >= 1 && r <= 1048576 && c <= 16384 ? { r, c } : null;
}

/**
 * Work around number-format parser limits: dots between date parts ("dd.mm.yyyy") and bare
 * currency symbols are quoted so they print literally.
 */
export function fixFormat(fmt: string): string {
  if (!fmt || fmt === "General") return "General";
  const bare = fmt.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
  let out = fmt;
  if (/[dmyhs]/i.test(bare) && !/[0#]\.[0#]/.test(bare)) out = out.replace(/\.(?=[dmyhs])/gi, "\\.");
  // Quote currency and other symbols outside quotes/brackets that the parser rejects.
  out = out.replace(/("[^"]*"|\[[^\]]*\])|([₺€£¥₹₽])/g, (m, keep, sym) => (keep ? m : `"${sym}"`));
  return out;
}

/** Office default theme (2013 and later), in the order workbooks index it. */
const THEME = ["FFFFFF", "000000", "E7E6E6", "44546A", "4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47", "0563C1", "954F72"];

/** Theme colour index plus tint (-1..1) → #rrggbb, like Excel computes it. */
export function themeColor(index: number, tint: number, _wb?: unknown): string {
  const hex = THEME[index] ?? "000000";
  let [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const apply = (v: number) => Math.round(tint < 0 ? v * (1 + tint) : v + (255 - v) * tint);
  if (tint) [r, g, b] = [apply(r), apply(g), apply(b)];
  return "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("");
}
