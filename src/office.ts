/**
 * Spreadsheet and Word documents, viewed and edited inside the preview.
 * Heavy libraries are imported only when such a file is opened.
 */
import { invoke } from "@tauri-apps/api/core";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { parseCsv, toCsv, colName } from "./sheet";
import { safeHtml, neuterLinks } from "./util";

const openUrl = (url: string) => invoke("open_url", { url });

export const SHEET = /\.(xlsx|xlsm|csv|tsv)$/i;
export const DOC = /\.docx$/i;

export async function readBytes(path: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_bytes", { path });
}

export async function writeBytes(path: string, data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return invoke<string>("write_bytes", bytes, { headers: { "x-path": encodeURIComponent(path) } });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A toolbar row with a status line and a Save button that lights up after edits. */
function toolbar(host: HTMLElement) {
  const bar = el("div", "office-bar");
  const status = el("span", "office-status");
  const save = el("button", "office-save", "Save");
  save.disabled = true;
  bar.append(status, save);
  host.appendChild(bar);
  return {
    bar, status, save,
    dirty() { save.disabled = false; status.textContent = "Edited"; },
    clean(msg: string) { save.disabled = true; status.textContent = msg; },
  };
}

// ---------------------------------------------------------------- spreadsheets

interface Grid { name: string; rows: string[][]; }

export async function openSheet(host: HTMLElement, path: string, alive: () => boolean) {
  const isCsv = /\.(csv|tsv)$/i.test(path);
  const sep = /\.tsv$/i.test(path) ? "\t" : ",";
  const bytes = await readBytes(path);
  if (!alive()) return;

  let grids: Grid[];
  let workbook: any = null;
  if (isCsv) {
    grids = [{ name: path.split("/").pop()!, rows: parseCsv(new TextDecoder().decode(bytes), sep) }];
  } else {
    const ExcelJS = (await import("exceljs")).default;
    workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes);
    grids = workbook.worksheets.map((ws: any) => {
      const rows: string[][] = [];
      ws.eachRow({ includeEmpty: true }, (row: any, r: number) => {
        const cells: string[] = [];
        row.eachCell({ includeEmpty: true }, (cell: any, c: number) => {
          cells[c - 1] = cell.formula ? "=" + cell.formula : cell.text ?? "";
        });
        rows[r - 1] = Array.from(cells, (v) => v ?? "");
      });
      return { name: ws.name, rows: Array.from(rows, (r) => r ?? []) };
    });
  }
  if (!alive()) return;

  const tb = toolbar(host);
  tb.clean(isCsv ? "CSV" : `${grids.length} sheet${grids.length === 1 ? "" : "s"}`);
  const wrap = el("div", "sheet-wrap");
  const tabs = el("div", "sheet-tabs");
  host.append(wrap, tabs);
  let current = 0;
  const edits = new Map<string, string>(); // "sheet:r:c" -> value

  const draw = () => {
    const g = grids[current];
    const nRows = Math.max(g.rows.length + 5, 30);
    const nCols = Math.max(...g.rows.map((r) => r.length), 0) + 3;
    const cols = Math.max(nCols, 8);
    const table = el("table", "sheet");
    const head = el("tr");
    head.appendChild(el("th", "corner"));
    for (let c = 0; c < cols; c++) head.appendChild(el("th", "", colName(c)));
    table.appendChild(head);
    const limit = Math.min(nRows, 5000);
    for (let r = 0; r < limit; r++) {
      const tr = el("tr");
      tr.appendChild(el("th", "", String(r + 1)));
      for (let c = 0; c < cols; c++) {
        const td = el("td");
        td.textContent = g.rows[r]?.[c] ?? "";
        td.dataset.r = String(r);
        td.dataset.c = String(c);
        if (/^-?[\d.,]+%?$/.test(td.textContent)) td.className = "num";
        tr.appendChild(td);
      }
      table.appendChild(tr);
    }
    wrap.replaceChildren(table);
    if (nRows > limit) wrap.appendChild(el("div", "sheet-more", `Showing the first ${limit} rows.`));
    tabs.replaceChildren(...grids.map((gr, i) => {
      const b = el("button", i === current ? "on" : "", gr.name);
      b.onclick = () => { current = i; draw(); };
      return b;
    }));
    tabs.classList.toggle("hidden", grids.length < 2);
  };

  // Click selects, typing or double-click edits, Enter/Tab commit and move like a spreadsheet.
  let sel: HTMLTableCellElement | null = null;
  const select = (td: HTMLTableCellElement | null) => {
    sel?.classList.remove("sel");
    sel = td;
    sel?.classList.add("sel");
    sel?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const move = (dr: number, dc: number) => {
    if (!sel) return;
    const r = Number(sel.dataset.r) + dr, c = Number(sel.dataset.c) + dc;
    const next = wrap.querySelector<HTMLTableCellElement>(`td[data-r="${r}"][data-c="${c}"]`);
    if (next) select(next);
  };
  const commit = (td: HTMLTableCellElement, value: string) => {
    const g = grids[current];
    const r = Number(td.dataset.r), c = Number(td.dataset.c);
    while (g.rows.length <= r) g.rows.push([]);
    const row = g.rows[r];
    while (row.length <= c) row.push("");
    if (row[c] === value) return;
    row[c] = value;
    td.textContent = value;
    edits.set(`${current}:${r}:${c}`, value);
    tb.dirty();
  };
  const edit = (td: HTMLTableCellElement, initial?: string) => {
    const input = el("input", "cell-input");
    input.value = initial ?? td.textContent ?? "";
    td.textContent = "";
    td.appendChild(input);
    input.focus();
    if (initial === undefined) input.select();
    const finish = (save: boolean, dr = 0, dc = 0) => {
      const v = input.value;
      input.remove();
      if (save) commit(td, v); else td.textContent = grids[current].rows[Number(td.dataset.r)]?.[Number(td.dataset.c)] ?? "";
      select(td);
      move(dr, dc);
      wrap.focus();
    };
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true, e.shiftKey ? -1 : 1, 0);
      else if (e.key === "Tab") { e.preventDefault(); finish(true, 0, e.shiftKey ? -1 : 1); }
      else if (e.key === "Escape") finish(false);
    };
    input.onblur = () => { if (input.isConnected) finish(true); };
  };
  wrap.tabIndex = 0;
  wrap.addEventListener("mousedown", (e) => {
    const td = (e.target as HTMLElement).closest("td") as HTMLTableCellElement | null;
    if (td && !td.querySelector("input")) { select(td); setTimeout(() => wrap.focus()); }
  });
  wrap.addEventListener("dblclick", (e) => {
    const td = (e.target as HTMLElement).closest("td") as HTMLTableCellElement | null;
    if (td) edit(td);
  });
  wrap.addEventListener("keydown", (e) => {
    if (!sel || (e.target as HTMLElement).tagName === "INPUT") return;
    const arrows: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (arrows[e.key]) { e.preventDefault(); move(...arrows[e.key]); }
    else if (e.key === "Enter") { e.preventDefault(); edit(sel); }
    else if (e.key === "Tab") { e.preventDefault(); move(0, e.shiftKey ? -1 : 1); }
    else if (e.key === "Backspace" || e.key === "Delete") { e.preventDefault(); commit(sel, ""); }
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) { e.preventDefault(); edit(sel, e.key); }
  });

  tb.save.onclick = async () => {
    try {
      let out: ArrayBuffer | Uint8Array;
      if (isCsv) out = new TextEncoder().encode(toCsv(grids[0].rows, sep));
      else {
        for (const [key, value] of edits) {
          const [s, r, c] = key.split(":").map(Number);
          const cell = workbook.worksheets[s].getCell(r + 1, c + 1);
          if (value.startsWith("=")) cell.value = { formula: value.slice(1) };
          else if (value !== "" && !isNaN(Number(value)) && /^-?\d+(\.\d+)?$/.test(value.trim())) cell.value = Number(value);
          else cell.value = value === "" ? null : value;
        }
        out = await workbook.xlsx.writeBuffer();
      }
      await writeBytes(path, out);
      edits.clear();
      tb.clean("Saved. The previous version is in Fawn’s backups.");
    } catch (err) {
      message(`The file was not saved: ${err}`, { title: "Could not save", kind: "error" });
    }
  };
  draw();
}

// ---------------------------------------------------------------- Word documents

export async function openDoc(host: HTMLElement, path: string, alive: () => boolean) {
  const bytes = await readBytes(path);
  if (!alive()) return;
  const tb = toolbar(host);
  const editBtn = el("button", "office-edit", "Edit");
  tb.bar.insertBefore(editBtn, tb.save);
  tb.save.classList.add("hidden");
  tb.clean("Word document");
  const page = el("div", "doc-view");
  host.appendChild(page);

  const { renderAsync } = await import("docx-preview");
  if (!alive()) return;
  // altChunks would embed the document's own HTML in a same-origin frame: never render them.
  await renderAsync(bytes, page, undefined, { inWrapper: true, ignoreLastRenderedPageBreak: true, experimental: true, renderAltChunks: false });
  page.querySelectorAll("iframe, script, object, embed").forEach((n) => n.remove());
  neuterLinks(page, openUrl);

  editBtn.onclick = async () => {
    const ok = await ask(
      "Editing keeps text, headings, lists, bold, italic, underline and tables. Images, comments, tracked changes and page layout are not kept when you save. The original is backed up first.",
      { title: "Edit this document?", kind: "info", okLabel: "Edit", cancelLabel: "Cancel" });
    if (!ok || !alive()) return;
    const mammoth = (await import("mammoth")).default;
    const { value } = await mammoth.convertToHtml({ arrayBuffer: bytes.slice(0) });
    const editor = el("div", "doc-edit");
    editor.contentEditable = "true";
    editor.innerHTML = await safeHtml(value.replace(/<img\b[^>]*>/gi, ""));
    neuterLinks(editor, openUrl);
    const fmt = el("div", "doc-format");
    const cmds: [string, string, string?][] = [["B", "bold"], ["I", "italic"], ["U", "underline"], ["H1", "formatBlock", "h1"], ["H2", "formatBlock", "h2"], ["¶", "formatBlock", "p"], ["• List", "insertUnorderedList"], ["1. List", "insertOrderedList"]];
    for (const [label, cmd, arg] of cmds) {
      const b = el("button", "", label);
      b.onmousedown = (e) => { e.preventDefault(); document.execCommand(cmd, false, arg); tb.dirty(); };
      fmt.appendChild(b);
    }
    editor.addEventListener("input", () => tb.dirty());
    page.replaceWith(fmt, editor);
    editBtn.classList.add("hidden");
    tb.save.classList.remove("hidden");
    tb.clean("Editing");
    editor.focus();
    tb.save.onclick = async () => {
      try {
        const out = await htmlToDocx(editor);
        await writeBytes(path, out);
        tb.clean("Saved. The original is in Fawn’s backups.");
      } catch (err) {
        message(`The document was not saved: ${err}`, { title: "Could not save", kind: "error" });
      }
    };
  };
}

/** Turn the edited HTML back into a .docx with the formatting the editor supports. */
export async function htmlToDocx(root: HTMLElement): Promise<ArrayBuffer> {
  const d = await import("docx");
  type Fmt = { bold?: boolean; italics?: boolean; underline?: object };
  const runs = (node: Node, f: Fmt = {}): any[] => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ? [new d.TextRun({ text: node.textContent, ...f })] : [];
    if (!(node instanceof HTMLElement)) return [];
    const tag = node.tagName;
    if (tag === "BR") return [new d.TextRun({ text: "", break: 1 })];
    const next: Fmt = { ...f };
    if (tag === "B" || tag === "STRONG") next.bold = true;
    if (tag === "I" || tag === "EM") next.italics = true;
    if (tag === "U") next.underline = {};
    return Array.from(node.childNodes).flatMap((c) => runs(c, next));
  };
  const blocks: any[] = [];
  const heading: Record<string, any> = { H1: d.HeadingLevel.HEADING_1, H2: d.HeadingLevel.HEADING_2, H3: d.HeadingLevel.HEADING_3, H4: d.HeadingLevel.HEADING_4 };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.textContent?.trim()) blocks.push(new d.Paragraph({ children: runs(node) }));
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    if (heading[tag]) blocks.push(new d.Paragraph({ heading: heading[tag], children: runs(node) }));
    else if (tag === "UL" || tag === "OL") {
      for (const li of Array.from(node.children)) {
        blocks.push(new d.Paragraph(tag === "UL"
          ? { bullet: { level: 0 }, children: runs(li) }
          : { numbering: { reference: "fawn-numbers", level: 0 }, children: runs(li) }));
      }
    } else if (tag === "TABLE") {
      const rows = Array.from(node.querySelectorAll("tr")).map((tr) => new d.TableRow({
        children: Array.from(tr.children).map((cell) => new d.TableCell({ children: [new d.Paragraph({ children: runs(cell) })] })),
      }));
      if (rows.length) blocks.push(new d.Table({ rows, width: { size: 100, type: d.WidthType.PERCENTAGE } }));
    } else if (tag === "P" || tag === "DIV" || tag === "BLOCKQUOTE" || tag === "PRE") {
      if (Array.from(node.children).some((c) => /^(P|DIV|UL|OL|TABLE|H\d)$/.test(c.tagName))) Array.from(node.childNodes).forEach(walk);
      else blocks.push(new d.Paragraph({ children: runs(node) }));
    } else Array.from(node.childNodes).forEach(walk);
  };
  Array.from(root.childNodes).forEach(walk);
  const doc = new d.Document({
    numbering: { config: [{ reference: "fawn-numbers", levels: [{ level: 0, format: d.LevelFormat.DECIMAL, text: "%1.", alignment: d.AlignmentType.START }] }] },
    sections: [{ children: blocks.length ? blocks : [new d.Paragraph("")] }],
  });
  const blob = await d.Packer.toBlob(doc);
  return blob.arrayBuffer();
}
