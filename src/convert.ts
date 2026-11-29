/**
 * Right-click → Convert to. macOS's own sips/textutil handle images and rich text;
 * the conversions below cover what they cannot (Markdown, CSV, Excel, JSON).
 */
import { invoke } from "@tauri-apps/api/core";
import { parseCsv, toCsv } from "./sheet";
import { escapeHtml } from "./util";

const ext = (p: string) => (p.match(/\.([^./]+)$/)?.[1] ?? "").toLowerCase();

type Fn = (path: string) => Promise<Uint8Array | ArrayBuffer>;
const text = async (p: string) => new TextDecoder().decode(await invoke<ArrayBuffer>("read_bytes", { path: p }));
const enc = (s: string) => new TextEncoder().encode(s);

async function mdHtml(p: string) {
  const { marked } = await import("marked");
  const { safeHtml } = await import("./util");
  return safeHtml(await marked.parse(await text(p)));
}

/** Rows of the first sheet of a workbook, as display text. */
async function sheetRows(p: string): Promise<string[][]> {
  if (/^(csv|tsv)$/.test(ext(p))) return parseCsv(await text(p), ext(p) === "tsv" ? "\t" : ",");
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await invoke<ArrayBuffer>("read_bytes", { path: p }));
  const ws = wb.worksheets[0];
  const rows: string[][] = [];
  ws?.eachRow({ includeEmpty: true }, (row, r) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (c, i) => { cells[i - 1] = c.text ?? ""; });
    rows[r - 1] = Array.from(cells, (v) => v ?? "");
  });
  return Array.from(rows, (r) => r ?? []);
}

async function rowsToXlsx(rows: string[][]) {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1");
  for (const r of rows) ws.addRow(r.map((v) => (/^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v)));
  ws.getRow(1).font = { bold: true };
  return wb.xlsx.writeBuffer();
}

export function toObjects(rows: string[][]) {
  const [head = [], ...body] = rows;
  return body.filter((r) => r.some((v) => v !== "")).map((r) => Object.fromEntries(head.map((h, i) => [h || `column${i + 1}`, r[i] ?? ""])));
}

export function fromJson(src: string): string[][] {
  const data = JSON.parse(src);
  const list: Record<string, unknown>[] = Array.isArray(data) ? data : [data];
  const keys = [...new Set(list.flatMap((o) => (o && typeof o === "object" ? Object.keys(o) : [])))];
  const cell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  return [keys, ...list.map((o) => keys.map((k) => cell((o as any)?.[k])))];
}

/** "from>to" → converter. */
const OWN: Record<string, Fn> = {
  "md>html": async (p) => enc(`<!doctype html>\n<meta charset="utf-8">\n<title>${escapeHtml(p.split("/").pop() ?? "")}</title>\n<body style="font:16px/1.6 -apple-system,sans-serif;max-width:46em;margin:3em auto;padding:0 1em">\n${await mdHtml(p)}\n</body>\n`),
  "md>docx": async (p) => {
    const div = document.createElement("div");
    div.innerHTML = await mdHtml(p);
    const { htmlToDocx } = await import("./office");
    return htmlToDocx(div);
  },
  "md>txt": async (p) => { const d = document.createElement("div"); d.innerHTML = await mdHtml(p); return enc(d.innerText.replace(/\n{3,}/g, "\n\n")); },
  "txt>md": async (p) => enc(await text(p)),
  "docx>md": async (p) => {
    const mammoth = (await import("mammoth")).default as any;
    const { value } = await mammoth.convertToMarkdown({ arrayBuffer: await invoke<ArrayBuffer>("read_bytes", { path: p }) });
    return enc(value.replace(/\\([.\-()!#])/g, "$1"));
  },
  "csv>xlsx": async (p) => rowsToXlsx(await sheetRows(p)),
  "tsv>xlsx": async (p) => rowsToXlsx(await sheetRows(p)),
  "xlsx>csv": async (p) => enc(toCsv(await sheetRows(p))),
  "xlsx>json": async (p) => enc(JSON.stringify(toObjects(await sheetRows(p)), null, 2) + "\n"),
  "csv>json": async (p) => enc(JSON.stringify(toObjects(await sheetRows(p)), null, 2) + "\n"),
  "json>csv": async (p) => enc(toCsv(fromJson(await text(p)))),
  "json>xlsx": async (p) => rowsToXlsx(fromJson(await text(p))),
};

const LABEL: Record<string, string> = {
  md: "Markdown", txt: "Plain Text", html: "Web Page (HTML)", docx: "Word (.docx)", doc: "Word 97 (.doc)", odt: "OpenDocument",
  rtf: "Rich Text", xlsx: "Excel (.xlsx)", csv: "CSV", json: "JSON", png: "PNG", jpg: "JPEG", heic: "HEIC", tiff: "TIFF", gif: "GIF", bmp: "BMP",
};

export async function targets(path: string): Promise<{ to: string; label: string }[]> {
  const from = ext(path) === "markdown" ? "md" : ext(path);
  const own = Object.keys(OWN).filter((k) => k.startsWith(from + ">")).map((k) => k.split(">")[1]);
  const native = await invoke<string[]>("native_targets", { path }).catch(() => []);
  return [...new Set([...own, ...native])].map((to) => ({ to, label: LABEL[to] ?? to.toUpperCase() }));
}

/** Converts next to the original (never overwriting) and returns the new file's path. */
export async function convert(path: string, to: string): Promise<string> {
  const from = ext(path) === "markdown" ? "md" : ext(path);
  const own = OWN[`${from}>${to}`];
  if (!own) return invoke<string>("convert_native", { path, to });
  const out = await invoke<string>("unique_path", { path, ext: to });
  const data = await own(path);
  const { writeBytes } = await import("./office");
  await writeBytes(out, data);
  return out;
}
