/** Small, dependency-free helpers for delimited text and spreadsheet columns. */

/** RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string, sep = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === sep) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

export function toCsv(rows: string[][], sep = ","): string {
  // Drop trailing empty cells and rows so saving does not grow the file.
  const trimmed = rows.map((r) => { const c = [...r]; while (c.length && c[c.length - 1] === "") c.pop(); return c; });
  while (trimmed.length && !trimmed[trimmed.length - 1].length) trimmed.pop();
  const esc = (v: string) => (v.includes(sep) || /["\r\n]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return trimmed.map((r) => r.map(esc).join(sep)).join("\n") + "\n";
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
export function colName(i: number): string {
  let s = "";
  i += 1;
  while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
  return s;
}
