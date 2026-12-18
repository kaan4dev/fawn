/**
 * CSV and TSV shown as a table to read: a header that stays on top, numbers right-aligned with a
 * small bar for their size, the rest left as text. Editing is the spreadsheet view (grid.ts).
 */
import { parseCsv } from "./sheet";

const MAX_ROWS = 2000;
const NUM = /^-?[\d.,\s]+%?$/;

/** A number written with a dot or a comma as the decimal mark, or null. */
export function cellNumber(s: string): number | null {
  const t = s.trim();
  if (!t || !NUM.test(t) || !/\d/.test(t)) return null;
  let v = t.replace(/[\s%]/g, "");
  // 1.234,5 / 1,234.5 / 12,5 / 12.5
  if (/,\d{1,2}$/.test(v) && !/\.\d+$/.test(v)) v = v.replace(/\./g, "").replace(",", ".");
  else v = v.replace(/,/g, "");
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function renderTable(host: HTMLElement, text: string, tsv: boolean): { rows: number; cols: number } {
  const rows = parseCsv(text, tsv ? "\t" : text.split("\n", 1)[0].split(";").length > text.split("\n", 1)[0].split(",").length ? ";" : ",");
  const head = rows[0] ?? [];
  const body = rows.slice(1).filter((r) => r.some((c) => c.trim()));
  const cols = Math.max(head.length, ...body.slice(0, 200).map((r) => r.length));
  // A column is numeric when nearly all its filled cells are numbers; its bar is relative to its largest value.
  const numeric: boolean[] = [], max: number[] = [];
  for (let c = 0; c < cols; c++) {
    const vals = body.slice(0, 500).map((r) => r[c] ?? "").filter((v) => v.trim());
    const nums = vals.map(cellNumber).filter((n): n is number => n !== null);
    // Identifiers and codes (all whole numbers of one length, or a header that says so) read as text.
    const idLike = /^(sicil|id|no|nr|kod|code|yıl|year|ay|month|tc|telefon|phone|zip|posta)\b/i.test((head[c] ?? "").trim())
      || (vals.length > 1 && vals.every((v) => /^\d{4,}$/.test(v.trim())) && new Set(vals.map((v) => v.trim().length)).size === 1);
    numeric[c] = !idLike && vals.length > 0 && nums.length / vals.length > 0.9;
    max[c] = nums.length ? Math.max(...nums.map(Math.abs)) : 0;
  }
  const wrap = document.createElement("div");
  wrap.className = "tview";
  const table = document.createElement("table");
  const thead = table.createTHead().insertRow();
  for (let c = 0; c < cols; c++) {
    const th = document.createElement("th");
    th.textContent = head[c] ?? "";
    if (numeric[c]) th.className = "num";
    thead.appendChild(th);
  }
  const tb = table.createTBody();
  for (const r of body.slice(0, MAX_ROWS)) {
    const tr = tb.insertRow();
    for (let c = 0; c < cols; c++) {
      const td = tr.insertCell();
      const v = r[c] ?? "";
      td.textContent = v;
      if (numeric[c]) {
        td.className = "num";
        const n = cellNumber(v);
        if (n !== null && max[c] > 0) {
          const bar = document.createElement("i");
          bar.style.width = `${Math.max(2, Math.round((Math.abs(n) / max[c]) * 56))}px`;
          td.appendChild(bar);
        }
      }
    }
  }
  wrap.appendChild(table);
  if (body.length > MAX_ROWS) {
    const more = document.createElement("div");
    more.className = "tview-more";
    more.textContent = `Showing the first ${MAX_ROWS} of ${body.length} rows. Choose Edit as Spreadsheet in ••• to see all.`;
    wrap.appendChild(more);
  }
  host.appendChild(wrap);
  // A file shown before may have left the panel scrolled sideways.
  host.scrollLeft = 0; wrap.scrollLeft = 0;
  return { rows: body.length, cols };
}
