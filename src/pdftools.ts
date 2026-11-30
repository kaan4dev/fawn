/**
 * PDF page tools: rotate, delete, extract, merge. pdf-lib is loaded only when one is used.
 * Every change keeps the original in Fawn's backups (write_bytes does that).
 */
import { invoke } from "@tauri-apps/api/core";
import { open as pickFile, message } from "@tauri-apps/plugin-dialog";

/** "1-3, 5, 8-" for a 10-page file → [0,1,2,4,7,8,9] (0-based, sorted, unique). Null if invalid. */
export function parsePages(input: string, count: number): number[] | null {
  const out = new Set<number>();
  const parts = input.split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) return null;
  for (const p of parts) {
    const m = p.match(/^(\d+)?(-)?(\d+)?$/);
    if (!m || (!m[1] && !m[3])) return null;
    const a = m[1] ? Number(m[1]) : 1;
    const b = m[2] ? (m[3] ? Number(m[3]) : count) : a;
    if (a < 1 || b > count || a > b) return null;
    for (let i = a; i <= b; i++) out.add(i - 1);
  }
  return [...out].sort((x, y) => x - y);
}

async function load(path: string) {
  const { PDFDocument } = await import("pdf-lib");
  const bytes = await invoke<ArrayBuffer>("read_bytes", { path });
  return PDFDocument.load(bytes, { ignoreEncryption: false });
}

async function write(path: string, data: Uint8Array) {
  await invoke("write_bytes", data, { headers: { "x-path": encodeURIComponent(path) } });
}

export async function pageCount(path: string) { return (await load(path)).getPageCount(); }

export async function rotate(path: string, pages: number[], degrees: 90 | 180 | 270) {
  const { degrees: deg } = await import("pdf-lib");
  const doc = await load(path);
  for (const i of pages) {
    const page = doc.getPage(i);
    page.setRotation(deg((page.getRotation().angle + degrees) % 360));
  }
  await write(path, await doc.save());
}

export async function remove(path: string, pages: number[]) {
  const doc = await load(path);
  if (pages.length >= doc.getPageCount()) throw new Error("A PDF needs at least one page.");
  for (const i of [...pages].sort((a, b) => b - a)) doc.removePage(i);
  await write(path, await doc.save());
}

/** Copy pages into a new file next to the original; returns its path. */
export async function extract(path: string, pages: number[]) {
  const { PDFDocument } = await import("pdf-lib");
  const src = await load(path);
  const out = await PDFDocument.create();
  for (const p of await out.copyPages(src, pages)) out.addPage(p);
  const target = await invoke<string>("unique_path", { path: path.replace(/\.pdf$/i, " pages.pdf"), ext: "pdf" });
  await write(target, await out.save());
  return target;
}

/** Append other PDFs chosen in a file dialog to the end of this one. */
export async function mergeInto(path: string): Promise<boolean> {
  const picked = await pickFile({ multiple: true, filters: [{ name: "PDF", extensions: ["pdf"] }], title: "Choose PDFs to add at the end" });
  const files = (Array.isArray(picked) ? picked : picked ? [picked] : []).filter((f) => f !== path);
  if (!files.length) return false;
  const doc = await load(path);
  for (const f of files) {
    try {
      const other = await load(f);
      for (const p of await doc.copyPages(other, other.getPageIndices())) doc.addPage(p);
    } catch (err) {
      await message(`${f.split("/").pop()} could not be added: ${err}`, { title: "Merge", kind: "error" });
    }
  }
  await write(path, await doc.save());
  return true;
}
