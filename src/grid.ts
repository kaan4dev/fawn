/**
 * Fawn's spreadsheet editor. Works directly on an ExcelJS workbook so formatting survives a
 * save, evaluates formulas with fast-formula-parser and draws only the cells on screen, so
 * sheets with tens of thousands of rows stay smooth. Loaded only when a spreadsheet opens.
 */
import ExcelJS from "exceljs";
import FormulaParser from "fast-formula-parser";
import { invoke } from "@tauri-apps/api/core";
import { message, ask } from "@tauri-apps/plugin-dialog";
import { Menu } from "@tauri-apps/api/menu";
import { parseCsv, toCsv, colName } from "./sheet";
import { fixFormat, colIndex, parseRef, themeColor } from "./gridlib";

type WS = ExcelJS.Worksheet;
type Pos = { r: number; c: number }; // 1-based, like Excel
type Rect = { r1: number; c1: number; r2: number; c2: number };

const SSF = (FormulaParser as any).SSF;
const ROW_H = 21;
const HEAD_W = 46;
const HEAD_H = 22;
const MIN_ROWS = 60;
const MIN_COLS = 18;
const FONTS = ["Calibri", "Aptos", "Arial", "Helvetica Neue", "Times New Roman", "Georgia", "Courier New", "Menlo", "Verdana"];
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36];
const FORMATS: [string, string][] = [
  ["General", "General"], ["Number", "#,##0.00"], ["Whole number", "#,##0"],
  ["Lira", '#,##0.00 "₺"'], ["Dollar", '"$"#,##0.00'], ["Euro", '#,##0.00 "€"'],
  ["Percent", "0%"], ["Percent 0.00", "0.00%"], ["Date", "dd.mm.yyyy"], ["Date and time", "dd.mm.yyyy hh:mm"],
  ["Time", "hh:mm"], ["Text", "@"],
];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const excelDate = (d: Date) => (d.getTime() - Date.UTC(1899, 11, 30)) / 86400000;

/** One recorded change, undone by putting `before` back. */
interface Change { sheet: number; r: number; c: number; before: CellState; after: CellState }
interface CellState { value: ExcelJS.CellValue; style: Partial<ExcelJS.Style> }
type Step = { kind: "cells"; changes: Change[] } | { kind: "sheet"; sheet: number; before: any; after: any };

export async function openGrid(host: HTMLElement, path: string, alive: () => boolean) {
  const isCsv = /\.(csv|tsv)$/i.test(path);
  const sep = /\.tsv$/i.test(path) ? "\t" : ",";
  const bytes = await invoke<ArrayBuffer>("read_bytes", { path });
  if (!alive()) return;

  const wb = new ExcelJS.Workbook();
  if (isCsv) {
    const ws = wb.addWorksheet(path.split("/").pop()!.replace(/\.\w+$/, "").slice(0, 31) || "Sheet1");
    for (const row of parseCsv(new TextDecoder().decode(bytes), sep)) {
      ws.addRow(row.map((v) => (/^-?\d+(\.\d+)?$/.test(v.trim()) && !/^0\d/.test(v.trim()) ? Number(v) : v)));
    }
  } else {
    await wb.xlsx.load(bytes);
    if (!wb.worksheets.length) wb.addWorksheet("Sheet1");
  }
  if (!alive()) return;
  new Grid(host, wb, path, isCsv, sep).mount();
}

class Grid {
  private sheet = 0;
  private sel: Rect = { r1: 1, c1: 1, r2: 1, c2: 1 };
  private active: Pos = { r: 1, c: 1 };
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  private dirty = false;
  private memo = new Map<string, any>();
  private evaluating = new Set<string>();
  private parser: any;
  private merges: { master: Map<string, Rect>; covered: Set<string> } = { master: new Map(), covered: new Set() };
  private colX: number[] = [];
  private rowY: number[] = [];
  private editing: HTMLInputElement | null = null;
  private frame = 0;

  // DOM
  private root = el("div", "grid-root");
  private bar = el("div", "grid-toolbar");
  private fbar = el("div", "grid-formula");
  private nameBox = el("input", "grid-name");
  private formula = el("input", "grid-fx");
  private view = el("div", "grid-view");
  private body = el("div", "grid-body");
  private sizer = el("div", "grid-sizer");
  private cells = el("div", "grid-cells");
  private colHead = el("div", "grid-colhead");
  private rowHead = el("div", "grid-rowhead");
  private selBox = el("div", "grid-sel");
  private tabs = el("div", "grid-tabs");
  private status = el("div", "grid-status");
  private find = el("input", "grid-find");

  constructor(private host: HTMLElement, private wb: ExcelJS.Workbook, private path: string,
              private isCsv: boolean, private sep: string) {
    this.parser = new (FormulaParser as any)({
      onCell: ({ sheet, row, col }: any) => this.valueAt(this.sheetIndex(sheet), row, col),
      onRange: (ref: any) => {
        const s = this.sheetIndex(ref.sheet);
        const ws = this.wb.worksheets[s];
        const r2 = Math.min(ref.to.row, Math.max(ws.rowCount, 1));
        const c2 = Math.min(ref.to.col, Math.max(ws.columnCount, 1));
        const out: any[][] = [];
        for (let r = ref.from.row; r <= r2; r++) {
          const row: any[] = [];
          for (let c = ref.from.col; c <= c2; c++) row.push(this.valueAt(s, r, c));
          out.push(row);
        }
        return out;
      },
    });
  }

  private get ws(): WS { return this.wb.worksheets[this.sheet]; }
  private sheetIndex(name?: string) {
    if (!name) return this.sheet;
    const i = this.wb.worksheets.findIndex((w) => w.name.toLowerCase() === name.toLowerCase());
    return i < 0 ? this.sheet : i;
  }

  // ------------------------------------------------------------------ values

  /** Value used by formulas and the status bar: formulas evaluated, dates as serials. */
  private valueAt(s: number, r: number, c: number): any {
    const key = `${s}:${r}:${c}`;
    if (this.memo.has(key)) return this.memo.get(key);
    const cell = this.wb.worksheets[s]?.findCell(r, c);
    let v: any = cell ? cell.value : null;
    const f = cell ? formulaOf(cell) : null;
    if (f) {
      if (this.evaluating.has(key)) return "#REF!"; // circular reference
      this.evaluating.add(key);
      try {
        const res = this.parser.parse(f, { sheet: this.wb.worksheets[s].name, row: r, col: c });
        v = res && typeof res === "object" && "_error" in res ? String(res) : Array.isArray(res) ? res[0]?.[0] : res;
      } catch (e: any) {
        v = e?.error ?? (String(e).match(/#[A-Z/0!?]+/)?.[0] ?? "#ERROR!");
      } finally {
        this.evaluating.delete(key);
      }
    } else if (v && typeof v === "object") {
      if (v instanceof Date) v = excelDate(v);
      else if ("richText" in v) v = (v as any).richText.map((t: any) => t.text).join("");
      else if ("text" in v) v = (v as any).text;
      else if ("result" in v) v = (v as any).result;
      else if ("error" in v) v = (v as any).error;
    }
    if (v instanceof Date) v = excelDate(v);
    this.memo.set(key, v ?? null);
    return v ?? null;
  }

  /** What the cell shows: value formatted with its number format. */
  private display(r: number, c: number): string {
    const v = this.valueAt(this.sheet, r, c);
    if (v === null || v === undefined || v === "") return "";
    if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
    if (typeof v === "number") {
      const fmt = this.ws.findCell(r, c)?.numFmt || "General";
      try { return SSF.format(fixFormat(fmt), v); } catch { return String(Math.round(v * 1e10) / 1e10); }
    }
    return String(v);
  }

  /** What the formula bar and editor show. */
  private raw(r: number, c: number): string {
    const cell = this.ws.findCell(r, c);
    if (!cell) return "";
    const f = formulaOf(cell);
    if (f) return "=" + f;
    const v = cell.value;
    if (v instanceof Date) return this.display(r, c);
    if (v && typeof v === "object") return String(this.valueAt(this.sheet, r, c) ?? "");
    return v === null || v === undefined ? "" : String(v);
  }

  // ------------------------------------------------------------------ layout

  private colWidth(c: number) {
    const w = this.ws.getColumn(c).width;
    if (this.ws.getColumn(c).hidden) return 0;
    return Math.round((w ?? 9.5) * 7 + 5);
  }
  private rowHeight(r: number) {
    const row = this.ws.findRow(r);
    if (row?.hidden) return 0;
    return row?.height ? Math.round(row.height * 4 / 3) : ROW_H;
  }
  private extent() {
    return { rows: Math.max(this.ws.rowCount + 30, MIN_ROWS, this.active.r + 10), cols: Math.max(this.ws.columnCount + 6, MIN_COLS, this.active.c + 4) };
  }
  private relayout() {
    const { rows, cols } = this.extent();
    this.colX = [0];
    for (let c = 1; c <= cols; c++) this.colX[c] = this.colX[c - 1] + this.colWidth(c);
    this.rowY = [0];
    for (let r = 1; r <= rows; r++) this.rowY[r] = this.rowY[r - 1] + this.rowHeight(r);
    this.sizer.style.width = this.colX[cols] + "px";
    this.sizer.style.height = this.rowY[rows] + "px";
    // merged ranges
    this.merges = { master: new Map(), covered: new Set() };
    for (const m of ((this.ws as any).model?.merges ?? []) as string[]) {
      const [a, b] = m.split(":");
      const p = parseRef(a), q = parseRef(b ?? a);
      if (!p || !q) continue;
      const rect = { r1: p.r, c1: p.c, r2: q.r, c2: q.c };
      this.merges.master.set(`${p.r}:${p.c}`, rect);
      for (let r = p.r; r <= q.r; r++) for (let c = p.c; c <= q.c; c++) if (r !== p.r || c !== p.c) this.merges.covered.add(`${r}:${c}`);
    }
  }
  private frozen() {
    const v = (this.ws.views?.[0] ?? {}) as any;
    return v.state === "frozen" ? { rows: v.ySplit ?? 0, cols: v.xSplit ?? 0 } : { rows: 0, cols: 0 };
  }
  private find1(arr: number[], y: number) { // largest i with arr[i] <= y
    let lo = 0, hi = arr.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (arr[m] <= y) lo = m; else hi = m - 1; }
    return lo;
  }

  // ------------------------------------------------------------------ mount

  mount() {
    this.buildToolbar();
    this.fbar.append(this.nameBox, el("span", "grid-fx-label", "fx"), this.formula);
    this.nameBox.title = "Selected cell. Type a reference such as B12 and press Enter to go there.";
    this.formula.placeholder = "Value or formula, e.g. =SUM(B2:B20)";
    this.formula.spellcheck = false;
    this.view.append(this.colHead, this.rowHead, el("div", "grid-corner"), this.body);
    this.body.append(this.sizer);
    this.sizer.append(this.cells, this.selBox);
    this.root.append(this.bar, this.fbar, this.view, this.tabs, this.status);
    this.host.replaceChildren(this.root);
    this.root.tabIndex = 0;

    this.body.addEventListener("scroll", () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.body);
    this.wireMouse();
    this.wireKeys();
    this.wireFormulaBar();
    this.switchSheet(0);
    this.root.focus();
  }

  private schedule() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  private switchSheet(i: number) {
    this.commitEdit(true);
    this.sheet = i;
    this.sel = { r1: 1, c1: 1, r2: 1, c2: 1 };
    this.active = { r: 1, c: 1 };
    this.relayout();
    this.body.scrollTo(0, 0);
    this.drawTabs();
    this.draw();
  }

  // ------------------------------------------------------------------ drawing

  private draw() {
    const { rows, cols } = this.extent();
    const top = this.body.scrollTop, left = this.body.scrollLeft;
    const h = this.body.clientHeight, w = this.body.clientWidth;
    const fr = this.frozen();
    const r0 = Math.max(1, this.find1(this.rowY, top) + 1 - 1), r1 = Math.min(rows, this.find1(this.rowY, top + h) + 1);
    const c0 = Math.max(1, this.find1(this.colX, left) + 1 - 1), c1 = Math.min(cols, this.find1(this.colX, left + w) + 1);
    const want = new Set<string>();
    const rowsToDraw = new Set<number>(); for (let r = r0; r <= r1; r++) rowsToDraw.add(r); for (let r = 1; r <= fr.rows; r++) rowsToDraw.add(r);
    const colsToDraw = new Set<number>(); for (let c = c0; c <= c1; c++) colsToDraw.add(c); for (let c = 1; c <= fr.cols; c++) colsToDraw.add(c);
    // merged masters that start above/left of the window but reach into it
    for (const [k, m] of this.merges.master) if (m.r2 >= r0 && m.r1 <= r1 && m.c2 >= c0 && m.c1 <= c1) { rowsToDraw.add(m.r1); colsToDraw.add(m.c1); want.add(k); }

    const frag = document.createDocumentFragment();
    for (const r of rowsToDraw) for (const c of colsToDraw) {
      const k = `${r}:${c}`;
      if (this.merges.covered.has(k)) continue;
      frag.appendChild(this.cellEl(r, c, fr, top, left));
    }
    this.cells.replaceChildren(frag);

    // headers
    const ch = document.createDocumentFragment();
    for (const c of colsToDraw) {
      const d = el("div", "gh" + (c >= this.sel.c1 && c <= this.sel.c2 ? " on" : ""), colName(c - 1));
      const x = this.colX[c - 1] - (c <= fr.cols ? 0 : left);
      d.style.cssText = `left:${x + HEAD_W}px;width:${this.colX[c] - this.colX[c - 1]}px`;
      d.dataset.c = String(c);
      const grip = el("span", "grip");
      grip.dataset.c = String(c);
      d.appendChild(grip);
      ch.appendChild(d);
    }
    this.colHead.replaceChildren(ch);
    const rh = document.createDocumentFragment();
    for (const r of rowsToDraw) {
      const d = el("div", "gh" + (r >= this.sel.r1 && r <= this.sel.r2 ? " on" : ""), String(r));
      const y = this.rowY[r - 1] - (r <= fr.rows ? 0 : top);
      d.style.cssText = `top:${y + HEAD_H}px;height:${this.rowY[r] - this.rowY[r - 1]}px`;
      d.dataset.r = String(r);
      rh.appendChild(d);
    }
    this.rowHead.replaceChildren(rh);
    this.drawSelection();
  }

  private cellEl(r: number, c: number, fr: { rows: number; cols: number }, top: number, left: number) {
    const m = this.merges.master.get(`${r}:${c}`);
    const r2 = m ? m.r2 : r, c2 = m ? m.c2 : c;
    let x = this.colX[c - 1], y = this.rowY[r - 1];
    const wdt = this.colX[c2] - x, hgt = this.rowY[r2] - y;
    const d = el("div", "gc");
    if (r <= fr.rows) { y += top; d.classList.add("frz"); }
    if (c <= fr.cols) { x += left; d.classList.add("frz"); }
    const cell = this.ws.findCell(r, c);
    let css = `left:${x}px;top:${y}px;width:${wdt}px;height:${hgt}px;`;
    const text = this.display(r, c);
    if (cell) css += styleCss(cell, this.valueAt(this.sheet, r, c), this.wb);
    d.style.cssText = css;
    if (text) {
      const span = el("span", "", text);
      d.appendChild(span);
      if (/^#[A-Z/0!?]+$/.test(text)) d.classList.add("err");
    }
    return d;
  }

  private rectPx(rc: Rect) {
    const fr = this.frozen();
    const top = this.body.scrollTop, left = this.body.scrollLeft;
    const x = this.colX[rc.c1 - 1] + (rc.c1 <= fr.cols ? left : 0);
    const y = this.rowY[rc.r1 - 1] + (rc.r1 <= fr.rows ? top : 0);
    return { x, y, w: this.colX[rc.c2] - this.colX[rc.c1 - 1], h: this.rowY[rc.r2] - this.rowY[rc.r1 - 1] };
  }

  private drawSelection() {
    const n = this.normalized(this.sel);
    const p = this.rectPx(this.expandMerged(n));
    this.selBox.style.cssText = `left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px`;
    this.selBox.classList.toggle("multi", n.r1 !== n.r2 || n.c1 !== n.c2);
    this.nameBox.value = n.r1 === n.r2 && n.c1 === n.c2 ? addr(this.active) : `${addr({ r: n.r1, c: n.c1 })}:${addr({ r: n.r2, c: n.c2 })}`;
    if (document.activeElement !== this.formula) this.formula.value = this.raw(this.active.r, this.active.c);
    this.syncToolbar();
    this.drawStatus();
  }

  private normalized(s: Rect): Rect {
    return { r1: Math.min(s.r1, s.r2), c1: Math.min(s.c1, s.c2), r2: Math.max(s.r1, s.r2), c2: Math.max(s.c1, s.c2) };
  }
  private expandMerged(n: Rect): Rect {
    const m = this.merges.master.get(`${n.r1}:${n.c1}`);
    return m && n.r1 === n.r2 && n.c1 === n.c2 ? m : n;
  }

  private drawStatus() {
    const n = this.normalized(this.sel);
    let sum = 0, count = 0, nums = 0;
    const cells = (n.r2 - n.r1 + 1) * (n.c2 - n.c1 + 1);
    if (cells > 1 && cells < 200000) {
      for (let r = n.r1; r <= Math.min(n.r2, this.ws.rowCount); r++) for (let c = n.c1; c <= Math.min(n.c2, this.ws.columnCount); c++) {
        const v = this.valueAt(this.sheet, r, c);
        if (v === null || v === "") continue;
        count++;
        if (typeof v === "number") { sum += v; nums++; }
      }
    }
    const fmt = (x: number) => x.toLocaleString(undefined, { maximumFractionDigits: 4 });
    const parts = cells > 1 ? [nums ? `Sum ${fmt(sum)}` : "", nums ? `Average ${fmt(sum / nums)}` : "", `Count ${count}`].filter(Boolean) : [];
    this.status.innerHTML = "";
    const left = el("span", "grid-stat", parts.join("     "));
    const right = el("span", "grid-saved", this.dirty ? "Edited, not saved (⌘S)" : this.isCsv ? "CSV" : "Saved");
    this.status.append(left, right);
  }

  private drawTabs() {
    this.tabs.replaceChildren(...this.wb.worksheets.map((ws, i) => {
      const b = el("button", i === this.sheet ? "on" : "", ws.name);
      b.onclick = () => i !== this.sheet && this.switchSheet(i);
      b.ondblclick = () => this.renameSheet(i, b);
      b.oncontextmenu = (e) => { e.preventDefault(); this.sheetMenu(i, b); };
      return b;
    }));
    if (!this.isCsv) {
      const add = el("button", "add", "+");
      add.title = "Add a sheet";
      add.onclick = () => {
        let n = this.wb.worksheets.length + 1;
        while (this.wb.getWorksheet(`Sheet${n}`)) n++;
        this.wb.addWorksheet(`Sheet${n}`);
        this.markDirty();
        this.switchSheet(this.wb.worksheets.length - 1);
      };
      this.tabs.appendChild(add);
    }
  }

  // ------------------------------------------------------------------ toolbar

  private tb: Record<string, HTMLElement> = {};
  private buildToolbar() {
    const btn = (id: string, label: string, title: string, run: () => void, cls = "") => {
      const b = el("button", "tbtn " + cls, label);
      b.title = title;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = run;
      this.tb[id] = b;
      return b;
    };
    const sel = (id: string, title: string, options: [string, string][], run: (v: string) => void) => {
      const s = el("select", "tsel");
      s.title = title;
      for (const [label, value] of options) { const o = el("option", "", label); o.value = value; s.appendChild(o); }
      s.onchange = () => { run(s.value); this.root.focus(); };
      this.tb[id] = s;
      return s;
    };
    const color = (id: string, label: string, title: string, run: (v: string) => void) => {
      const wrap = el("label", "tcolor");
      wrap.title = title;
      const sw = el("span", "sw");
      const input = el("input");
      input.type = "color";
      input.oninput = () => { sw.style.background = input.value; };
      input.onchange = () => { run(input.value); this.root.focus(); };
      wrap.append(el("span", "lbl", label), sw, input);
      this.tb[id] = wrap;
      return wrap;
    };
    const gap = () => el("span", "tgap");

    const save = btn("save", "Save", "Save (⌘S)", () => this.save(), "primary");
    this.bar.append(
      btn("undo", "↶", "Undo (⌘Z)", () => this.undo()),
      btn("redo", "↷", "Redo (⌘⇧Z)", () => this.redo()),
      gap(),
      sel("font", "Font", FONTS.map((f) => [f, f]), (v) => this.styleSel((s) => ({ font: { ...s.font, name: v } }))),
      sel("size", "Font size", SIZES.map((n) => [String(n), String(n)]), (v) => this.styleSel((s) => ({ font: { ...s.font, size: Number(v) } }))),
      gap(),
      btn("bold", "B", "Bold (⌘B)", () => this.toggleFont("bold"), "b"),
      btn("italic", "I", "Italic (⌘I)", () => this.toggleFont("italic"), "i"),
      btn("underline", "U", "Underline (⌘U)", () => this.toggleFont("underline"), "u"),
      btn("strike", "S", "Strikethrough", () => this.toggleFont("strike"), "s"),
      color("color", "A", "Text colour", (v) => this.styleSel((s) => ({ font: { ...s.font, color: { argb: "FF" + v.slice(1).toUpperCase() } } }))),
      color("fill", "◧", "Fill colour", (v) => this.styleSel(() => ({ fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + v.slice(1).toUpperCase() } } as any }))),
      btn("nofill", "⌫", "No fill", () => this.styleSel(() => ({ fill: undefined as any }))),
      gap(),
      btn("left", "⇤", "Align left", () => this.align("left")),
      btn("center", "↔", "Align centre", () => this.align("center")),
      btn("right", "⇥", "Align right", () => this.align("right")),
      btn("wrap", "↵", "Wrap text", () => this.styleSel((s) => ({ alignment: { ...s.alignment, wrapText: !s.alignment?.wrapText } }))),
      btn("merge", "⊞", "Merge or unmerge cells", () => this.toggleMerge()),
      sel("border", "Borders", [["Borders", ""], ["All borders", "all"], ["Outline", "outline"], ["Bottom", "bottom"], ["Thick bottom", "thick"], ["No borders", "none"]], (v) => { if (v) this.borders(v); (this.tb.border as HTMLSelectElement).value = ""; }),
      gap(),
      sel("numfmt", "Number format", FORMATS.map(([l, f]) => [l, f]), (v) => this.styleSel(() => ({ numFmt: v }))),
      btn("decless", ".0", "Fewer decimals", () => this.decimals(-1)),
      btn("decmore", ".00", "More decimals", () => this.decimals(1)),
      gap(),
      btn("sortaz", "A→Z", "Sort rows by this column, ascending", () => this.sort(true)),
      btn("sortza", "Z→A", "Sort rows by this column, descending", () => this.sort(false)),
      btn("freeze", "❄", "Freeze rows and columns above and left of the selected cell; again to unfreeze", () => this.toggleFreeze()),
      gap(),
      this.find,
      el("span", "tflex"),
      save,
    );
    this.find.placeholder = "Find in sheet";
    this.find.spellcheck = false;
    this.find.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") this.findNext(this.find.value, e.shiftKey);
      if (e.key === "Escape") { this.find.value = ""; this.root.focus(); }
    };
    if (this.isCsv) for (const id of ["font", "size", "bold", "italic", "underline", "strike", "color", "fill", "nofill", "left", "center", "right", "wrap", "merge", "border", "numfmt", "decless", "decmore", "freeze"]) this.tb[id].classList.add("hidden");
  }

  private syncToolbar() {
    const cell = this.ws.findCell(this.active.r, this.active.c);
    const f: any = cell?.font ?? {};
    const a: any = cell?.alignment ?? {};
    (this.tb.font as HTMLSelectElement).value = FONTS.includes(f.name) ? f.name : "Calibri";
    (this.tb.size as HTMLSelectElement).value = String(SIZES.includes(f.size) ? f.size : 11);
    this.tb.bold.classList.toggle("on", !!f.bold);
    this.tb.italic.classList.toggle("on", !!f.italic);
    this.tb.underline.classList.toggle("on", !!f.underline);
    this.tb.strike.classList.toggle("on", !!f.strike);
    for (const k of ["left", "center", "right"]) this.tb[k].classList.toggle("on", a.horizontal === k);
    this.tb.wrap.classList.toggle("on", !!a.wrapText);
    this.tb.merge.classList.toggle("on", this.merges.master.has(`${this.active.r}:${this.active.c}`));
    const nf = cell?.numFmt || "General";
    (this.tb.numfmt as HTMLSelectElement).value = FORMATS.some(([, v]) => v === nf) ? nf : "General";
    this.tb.freeze.classList.toggle("on", this.frozen().rows + this.frozen().cols > 0);
    (this.tb.undo as HTMLButtonElement).disabled = !this.undoStack.length;
    (this.tb.redo as HTMLButtonElement).disabled = !this.redoStack.length;
    (this.tb.save as HTMLButtonElement).disabled = !this.dirty;
  }

  // ------------------------------------------------------------------ edits

  private snapshot(r: number, c: number): CellState {
    const cell = this.ws.findCell(r, c);
    return { value: cell ? clone(cell.value) : null, style: cell ? clone(cell.style) : {} };
  }
  private apply(sheet: number, r: number, c: number, st: CellState) {
    const cell = this.wb.worksheets[sheet].getCell(r, c);
    cell.value = clone(st.value);
    cell.style = clone(st.style) as ExcelJS.Style;
  }

  /** Run `fn` on every cell of the selection, recording one undo step. */
  private edit(fn: (r: number, c: number) => void, rect = this.normalized(this.sel)) {
    const changes: Change[] = [];
    const limit = 100000;
    let n = 0;
    for (let r = rect.r1; r <= rect.r2 && n < limit; r++) for (let c = rect.c1; c <= rect.c2 && n < limit; c++, n++) {
      const before = this.snapshot(r, c);
      fn(r, c);
      const after = this.snapshot(r, c);
      if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ sheet: this.sheet, r, c, before, after });
    }
    if (!changes.length) return;
    this.push({ kind: "cells", changes });
  }

  private push(step: Step) {
    this.undoStack.push(step);
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    this.markDirty();
  }

  private markDirty() {
    this.dirty = true;
    this.memo.clear();
    this.relayout();
    this.draw();
  }

  private undo() { this.replay(this.undoStack, this.redoStack, "before"); }
  private redo() { this.replay(this.redoStack, this.undoStack, "after"); }
  private replay(from: Step[], to: Step[], side: "before" | "after") {
    const step = from.pop();
    if (!step) return;
    if (step.kind === "cells") {
      for (const ch of step.changes) this.apply(ch.sheet, ch.r, ch.c, ch[side]);
      const first = step.changes[0];
      if (first.sheet !== this.sheet) this.switchSheet(first.sheet);
      this.active = { r: first.r, c: first.c };
      this.sel = { r1: first.r, c1: first.c, r2: first.r, c2: first.c };
    } else {
      (this.wb.worksheets[step.sheet] as any).model = clone(step[side]);
      if (step.sheet !== this.sheet) this.switchSheet(step.sheet);
    }
    to.push(step);
    this.dirty = true;
    this.memo.clear();
    this.relayout();
    this.draw();
  }

  /** Structural changes (rows, columns, sort, merge) snapshot the whole sheet for undo. */
  private structural(fn: () => void) {
    const before = clone((this.ws as any).model);
    fn();
    const after = clone((this.ws as any).model);
    this.push({ kind: "sheet", sheet: this.sheet, before, after });
  }

  private setValue(r: number, c: number, input: string) {
    const cell = this.ws.getCell(r, c);
    const t = input.trim();
    if (t.startsWith("=") && t.length > 1) { cell.value = { formula: t.slice(1) } as any; return; }
    if (t === "") { cell.value = null; return; }
    if (cell.numFmt === "@") { cell.value = input; return; }
    // Numbers typed the Turkish or English way, percentages, booleans and dd.mm.yyyy dates.
    const pct = /^-?[\d.,]+%$/.test(t);
    const num = parseNumber(pct ? t.slice(0, -1) : t);
    if (num !== null) { cell.value = pct ? num / 100 : num; if (pct && (!cell.numFmt || cell.numFmt === "General")) cell.numFmt = "0%"; return; }
    // Booleans, also typed the Turkish way (doğru / yanlış), as Excel in Turkish accepts them.
    if (/^(true|false|doğru|yanlış)$/i.test(t)) { cell.value = /^(true|doğru)$/i.test(t); return; }
    const d = t.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
    if (d) {
      cell.value = new Date(Date.UTC(+d[3], +d[2] - 1, +d[1]));
      if (!cell.numFmt || cell.numFmt === "General") cell.numFmt = "dd.mm.yyyy";
      return;
    }
    cell.value = input;
  }

  private styleSel(make: (s: Partial<ExcelJS.Style>) => Partial<ExcelJS.Style>) {
    const base = this.ws.findCell(this.active.r, this.active.c)?.style ?? {};
    const patch = make(clone(base));
    this.edit((r, c) => {
      const cell = this.ws.getCell(r, c);
      const s: any = { ...clone(cell.style) };
      for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete s[k]; else s[k] = v; }
      cell.style = s;
    });
  }

  private toggleFont(k: "bold" | "italic" | "underline" | "strike") {
    const on = !(this.ws.findCell(this.active.r, this.active.c)?.font as any)?.[k];
    this.edit((r, c) => { const cell = this.ws.getCell(r, c); cell.font = { ...(cell.font ?? {}), [k]: on }; });
  }

  private align(h: "left" | "center" | "right") {
    const cur = (this.ws.findCell(this.active.r, this.active.c)?.alignment as any)?.horizontal;
    this.edit((r, c) => { const cell = this.ws.getCell(r, c); cell.alignment = { ...(cell.alignment ?? {}), horizontal: cur === h ? undefined : h } as any; });
  }

  private decimals(d: number) {
    const cur = this.ws.findCell(this.active.r, this.active.c)?.numFmt || "General";
    let next: string;
    if (cur === "General" || cur === "@") next = d > 0 ? "0.0" : "0";
    else {
      const m = cur.match(/0\.(0+)/);
      const n = Math.max(0, (m ? m[1].length : 0) + d);
      next = m ? cur.replace(/0\.0+/, n ? "0." + "0".repeat(n) : "0") : n ? cur.replace(/0(?!.*0)/, "0." + "0".repeat(n)) : cur;
    }
    this.styleSel(() => ({ numFmt: next }));
  }

  private borders(kind: string) {
    const n = this.normalized(this.sel);
    const thin = { style: "thin", color: { argb: "FF9A9A9A" } } as any;
    this.edit((r, c) => {
      const cell = this.ws.getCell(r, c);
      const b: any = kind === "none" ? {} : { ...(cell.border ?? {}) };
      if (kind === "all") Object.assign(b, { top: thin, left: thin, bottom: thin, right: thin });
      if (kind === "outline") {
        if (r === n.r1) b.top = thin;
        if (r === n.r2) b.bottom = thin;
        if (c === n.c1) b.left = thin;
        if (c === n.c2) b.right = thin;
      }
      if (kind === "bottom" && r === n.r2) b.bottom = thin;
      if (kind === "thick" && r === n.r2) b.bottom = { style: "medium", color: { argb: "FF333333" } };
      cell.border = b;
    });
  }

  private toggleMerge() {
    const n = this.normalized(this.sel);
    const m = this.merges.master.get(`${n.r1}:${n.c1}`);
    this.structural(() => {
      if (m) this.ws.unMergeCells(m.r1, m.c1, m.r2, m.c2);
      else if (n.r1 !== n.r2 || n.c1 !== n.c2) {
        this.ws.mergeCells(n.r1, n.c1, n.r2, n.c2);
        const cell = this.ws.getCell(n.r1, n.c1);
        cell.alignment = { ...(cell.alignment ?? {}), horizontal: "center", vertical: "middle" } as any;
      }
    });
  }

  private toggleFreeze() {
    const fr = this.frozen();
    this.structural(() => {
      this.ws.views = fr.rows + fr.cols > 0
        ? [{ state: "normal" } as any]
        : [{ state: "frozen", ySplit: this.active.r - 1 || 1, xSplit: this.active.c - 1, topLeftCell: addr(this.active) } as any];
    });
  }

  private sort(asc: boolean) {
    const n = this.normalized(this.sel);
    const multi = n.r2 > n.r1;
    const r1 = multi ? n.r1 : 2, r2 = multi ? n.r2 : this.ws.rowCount; // a single cell sorts the whole table below the header
    if (r2 <= r1) return;
    const key = this.active.c;
    this.structural(() => {
      const rows: { values: any[]; styles: any[]; k: any }[] = [];
      const cols = Math.max(this.ws.columnCount, key);
      for (let r = r1; r <= r2; r++) {
        const values: any[] = [], styles: any[] = [];
        for (let c = 1; c <= cols; c++) { const cell = this.ws.getCell(r, c); values.push(clone(cell.value)); styles.push(clone(cell.style)); }
        rows.push({ values, styles, k: this.valueAt(this.sheet, r, key) });
      }
      const cmp = (a: any, b: any) => {
        const ea = a === null || a === "", eb = b === null || b === "";
        if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1; // blanks last
        if (typeof a === "number" && typeof b === "number") return a - b;
        return String(a).localeCompare(String(b), "tr", { numeric: true, sensitivity: "base" });
      };
      rows.sort((a, b) => (asc ? cmp(a.k, b.k) : -cmp(a.k, b.k)) || 0);
      rows.forEach((row, i) => row.values.forEach((v, j) => { const cell = this.ws.getCell(r1 + i, j + 1); cell.value = v; cell.style = row.styles[j]; }));
    });
  }

  private rowsCols(op: "insertRowAbove" | "insertRowBelow" | "deleteRows" | "insertColLeft" | "insertColRight" | "deleteCols") {
    const n = this.normalized(this.sel);
    this.structural(() => {
      if (op === "insertRowAbove") this.ws.spliceRows(n.r1, 0, []);
      if (op === "insertRowBelow") this.ws.spliceRows(n.r2 + 1, 0, []);
      if (op === "deleteRows") this.ws.spliceRows(n.r1, n.r2 - n.r1 + 1);
      if (op === "insertColLeft") this.ws.spliceColumns(n.c1, 0, []);
      if (op === "insertColRight") this.ws.spliceColumns(n.c2 + 1, 0, []);
      if (op === "deleteCols") this.ws.spliceColumns(n.c1, n.c2 - n.c1 + 1);
    });
  }

  // ------------------------------------------------------------------ editing UI

  private startEdit(initial?: string) {
    if (this.editing) return;
    const m = this.expandMerged({ r1: this.active.r, c1: this.active.c, r2: this.active.r, c2: this.active.c });
    const p = this.rectPx(m);
    const input = el("input", "grid-edit");
    input.spellcheck = false;
    input.value = initial ?? this.raw(this.active.r, this.active.c);
    input.style.cssText = `left:${p.x}px;top:${p.y}px;min-width:${p.w}px;height:${p.h}px`;
    this.sizer.appendChild(input);
    this.editing = input;
    input.focus();
    if (initial === undefined) input.setSelectionRange(input.value.length, input.value.length);
    input.oninput = () => { this.formula.value = input.value; input.style.width = Math.max(p.w, input.value.length * 8 + 16) + "px"; };
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); this.commitEdit(true); this.move(e.shiftKey ? -1 : 1, 0); }
      else if (e.key === "Tab") { e.preventDefault(); this.commitEdit(true); this.move(0, e.shiftKey ? -1 : 1); }
      else if (e.key === "Escape") { this.commitEdit(false); }
    };
    input.onblur = () => setTimeout(() => this.editing === input && document.activeElement !== this.formula && this.commitEdit(true), 0);
  }

  private commitEdit(save: boolean) {
    const input = this.editing;
    if (!input) return;
    this.editing = null;
    const v = input.value;
    input.remove();
    if (save && v !== this.raw(this.active.r, this.active.c)) {
      const { r, c } = this.active;
      this.edit(() => this.setValue(r, c, v), { r1: r, c1: c, r2: r, c2: c });
    }
    this.draw();
    this.root.focus();
  }

  private wireFormulaBar() {
    this.formula.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        const v = this.formula.value;
        if (this.editing) { this.editing.value = v; this.commitEdit(true); }
        else { const { r, c } = this.active; this.edit(() => this.setValue(r, c, v), { r1: r, c1: c, r2: r, c2: c }); this.root.focus(); }
      } else if (e.key === "Escape") { this.formula.value = this.raw(this.active.r, this.active.c); this.root.focus(); }
    };
    this.formula.oninput = () => { if (this.editing) this.editing.value = this.formula.value; };
    this.nameBox.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key !== "Enter") return;
      const p = parseRef(this.nameBox.value.trim().split(":")[0]);
      if (p) this.goTo(p.r, p.c, false);
      this.root.focus();
    };
  }

  // ------------------------------------------------------------------ navigation

  private goTo(r: number, c: number, extend: boolean) {
    r = Math.max(1, Math.min(1048576, r));
    c = Math.max(1, Math.min(16384, c));
    this.active = { r, c };
    if (extend) { this.sel.r2 = r; this.sel.c2 = c; }
    else this.sel = { r1: r, c1: c, r2: r, c2: c };
    const { rows, cols } = this.extent();
    if (r > this.rowY.length - 2 || c > this.colX.length - 2 || rows > this.rowY.length - 1 || cols > this.colX.length - 1) this.relayout();
    this.scrollIntoView(r, c);
    this.draw();
  }

  private move(dr: number, dc: number, extend = false, jump = false) {
    const from = extend ? { r: this.sel.r2, c: this.sel.c2 } : this.active;
    let r = from.r + dr, c = from.c + dc;
    if (jump) { // ⌘+arrow: to the edge of the data
      if (dr) r = dr > 0 ? Math.max(this.ws.rowCount, 1) : 1;
      if (dc) c = dc > 0 ? Math.max(this.ws.columnCount, 1) : 1;
    }
    if (extend) {
      this.sel.r2 = Math.max(1, r); this.sel.c2 = Math.max(1, c);
      this.scrollIntoView(this.sel.r2, this.sel.c2);
      this.draw();
    } else this.goTo(r, c, false);
  }

  private scrollIntoView(r: number, c: number) {
    const fr = this.frozen();
    const y = this.rowY[r - 1], h = this.rowY[r] - y, x = this.colX[c - 1], w = this.colX[c] - x;
    const topPad = this.rowY[fr.rows] ?? 0, leftPad = this.colX[fr.cols] ?? 0;
    const b = this.body;
    if (r > fr.rows) {
      if (y - topPad < b.scrollTop) b.scrollTop = y - topPad;
      else if (y + h > b.scrollTop + b.clientHeight) b.scrollTop = y + h - b.clientHeight;
    }
    if (c > fr.cols) {
      if (x - leftPad < b.scrollLeft) b.scrollLeft = x - leftPad;
      else if (x + w > b.scrollLeft + b.clientWidth) b.scrollLeft = x + w - b.clientWidth;
    }
  }

  private cellAt(e: MouseEvent): Pos | null {
    const rect = this.body.getBoundingClientRect();
    const fr = this.frozen();
    let x = e.clientX - rect.left, y = e.clientY - rect.top;
    if (x < 0 || y < 0) return null;
    const frozenH = this.rowY[fr.rows] ?? 0, frozenW = this.colX[fr.cols] ?? 0;
    if (y >= frozenH) y += this.body.scrollTop;
    if (x >= frozenW) x += this.body.scrollLeft;
    const r = this.find1(this.rowY, y) + 1, c = this.find1(this.colX, x) + 1;
    return { r, c };
  }

  private wireMouse() {
    let dragging = false;
    this.body.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).classList.contains("grid-edit")) return;
      const p = this.cellAt(e);
      if (!p) return;
      // While typing a formula, clicking a cell inserts its reference.
      if (this.editing && this.editing.value.startsWith("=")) {
        e.preventDefault();
        const ed = this.editing;
        const pos = ed.selectionStart ?? ed.value.length;
        ed.value = ed.value.slice(0, pos) + addr(p) + ed.value.slice(ed.selectionEnd ?? pos);
        this.formula.value = ed.value;
        setTimeout(() => ed.focus());
        return;
      }
      this.commitEdit(true);
      e.preventDefault();
      this.root.focus();
      if (e.shiftKey) { this.sel.r2 = p.r; this.sel.c2 = p.c; this.draw(); }
      else this.goTo(p.r, p.c, false);
      dragging = true;
    });
    addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const p = this.cellAt(e);
      if (p && (p.r !== this.sel.r2 || p.c !== this.sel.c2)) { this.sel.r2 = p.r; this.sel.c2 = p.c; this.drawSelection(); this.draw(); }
    });
    addEventListener("mouseup", () => { dragging = false; });
    this.body.addEventListener("dblclick", (e) => { if (this.cellAt(e)) this.startEdit(); });
    this.body.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const p = this.cellAt(e);
      const n = this.normalized(this.sel);
      if (p && !(p.r >= n.r1 && p.r <= n.r2 && p.c >= n.c1 && p.c <= n.c2)) this.goTo(p.r, p.c, false);
      this.cellMenu();
    });

    // Headers: click selects a column/row, drag the right edge of a column header to resize.
    this.colHead.addEventListener("mousedown", (e) => {
      const t = e.target as HTMLElement;
      const c = Number(t.dataset.c);
      if (!c) return;
      e.preventDefault();
      if (t.classList.contains("grip")) {
        const startX = e.clientX, startW = this.colX[c] - this.colX[c - 1];
        const mv = (ev: MouseEvent) => { this.ws.getColumn(c).width = Math.max(2, (startW + ev.clientX - startX - 5) / 7); this.relayout(); this.draw(); };
        const up = () => { removeEventListener("mousemove", mv); removeEventListener("mouseup", up); this.dirty = true; this.drawStatus(); this.syncToolbar(); };
        addEventListener("mousemove", mv);
        addEventListener("mouseup", up);
        return;
      }
      this.commitEdit(true);
      this.active = { r: 1, c };
      this.sel = e.shiftKey ? { ...this.sel, r1: 1, r2: Math.max(this.ws.rowCount, 1), c2: c } : { r1: 1, c1: c, r2: Math.max(this.ws.rowCount, 1), c2: c };
      this.draw();
      this.root.focus();
    });
    this.colHead.addEventListener("dblclick", (e) => {
      const t = e.target as HTMLElement;
      if (t.classList.contains("grip")) this.autofit(Number(t.dataset.c));
    });
    this.rowHead.addEventListener("mousedown", (e) => {
      const r = Number((e.target as HTMLElement).dataset.r);
      if (!r) return;
      e.preventDefault();
      this.commitEdit(true);
      this.active = { r, c: 1 };
      const lastCol = Math.max(this.ws.columnCount, 1);
      this.sel = e.shiftKey ? { ...this.sel, c1: 1, c2: lastCol, r2: r } : { r1: r, c1: 1, r2: r, c2: lastCol };
      this.draw();
      this.root.focus();
    });
    this.view.querySelector(".grid-corner")!.addEventListener("mousedown", () => {
      this.sel = { r1: 1, c1: 1, r2: Math.max(this.ws.rowCount, 1), c2: Math.max(this.ws.columnCount, 1) };
      this.active = { r: 1, c: 1 };
      this.draw();
    });
  }

  private autofit(c: number) {
    const ctx = document.createElement("canvas").getContext("2d")!;
    let max = 40;
    for (let r = 1; r <= Math.min(this.ws.rowCount, 2000); r++) {
      const t = this.display(r, c);
      if (!t) continue;
      const f: any = this.ws.findCell(r, c)?.font ?? {};
      ctx.font = `${f.bold ? "600 " : ""}${Math.round((f.size ?? 11) * 4 / 3)}px ${f.name ?? "Calibri"}, -apple-system`;
      max = Math.max(max, ctx.measureText(t).width + 14);
    }
    this.structural(() => { this.ws.getColumn(c).width = Math.min(120, (max - 5) / 7); });
  }

  private wireKeys() {
    this.root.addEventListener("keydown", (e) => {
      if (this.editing || e.target === this.formula || e.target === this.find || e.target === this.nameBox || (e.target as HTMLElement).tagName === "SELECT") return;
      const meta = e.metaKey || e.ctrlKey;
      const arrows: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
      if (arrows[e.key]) { e.preventDefault(); e.stopPropagation(); return this.move(...arrows[e.key], e.shiftKey, meta); }
      if (meta) {
        const k = e.key.toLowerCase();
        const run: Record<string, () => void> = {
          s: () => this.save(), z: () => (e.shiftKey ? this.redo() : this.undo()), y: () => this.redo(),
          b: () => this.toggleFont("bold"), i: () => this.toggleFont("italic"), u: () => this.toggleFont("underline"),
          c: () => this.copy(false), x: () => this.copy(true), v: () => void this.paste(), a: () => this.selectAll(),
          f: () => { this.find.focus(); this.find.select(); },
        };
        if (run[k]) { e.preventDefault(); e.stopPropagation(); run[k](); }
        return;
      }
      if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); e.stopPropagation(); return this.startEdit(); }
      if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); return this.move(0, e.shiftKey ? -1 : 1); }
      if (e.key === "Backspace" || e.key === "Delete") { e.preventDefault(); e.stopPropagation(); return this.edit((r, c) => { const cell = this.ws.findCell(r, c); if (cell) cell.value = null; }); }
      if (e.key === "PageDown" || e.key === "PageUp") { e.preventDefault(); const rows = Math.floor(this.body.clientHeight / ROW_H); return this.move(e.key === "PageDown" ? rows : -rows, 0, e.shiftKey); }
      if (e.key.length === 1 && !e.altKey) { e.preventDefault(); e.stopPropagation(); this.startEdit(e.key); }
    });
  }

  private selectAll() {
    this.sel = { r1: 1, c1: 1, r2: Math.max(this.ws.rowCount, 1), c2: Math.max(this.ws.columnCount, 1) };
    this.draw();
  }

  private findNext(q: string, back: boolean) {
    if (!q) return;
    const needle = q.toLocaleLowerCase("tr");
    const rows = this.ws.rowCount, cols = this.ws.columnCount;
    const total = rows * cols;
    let i = (this.active.r - 1) * cols + (this.active.c - 1);
    for (let n = 0; n < total; n++) {
      i = (i + (back ? -1 : 1) + total) % total;
      const r = Math.floor(i / cols) + 1, c = (i % cols) + 1;
      if (this.display(r, c).toLocaleLowerCase("tr").includes(needle)) return this.goTo(r, c, false);
    }
    this.status.querySelector(".grid-stat")!.textContent = `No cell contains “${q}”.`;
  }

  // ------------------------------------------------------------------ clipboard

  /** Tab-separated, like Excel and Google Sheets, so pasting works both ways. */
  private copy(cut: boolean) {
    const n = this.normalized(this.sel);
    const lines: string[] = [];
    for (let r = n.r1; r <= n.r2; r++) {
      const row: string[] = [];
      for (let c = n.c1; c <= n.c2; c++) row.push(this.display(r, c).replace(/[\t\n]/g, " "));
      lines.push(row.join("\t"));
    }
    navigator.clipboard.writeText(lines.join("\n"));
    this.clipboard = { rect: n, sheet: this.sheet, cut, text: lines.join("\n") };
    if (cut) this.selBox.classList.add("cut");
  }
  private clipboard: { rect: Rect; sheet: number; cut: boolean; text: string } | null = null;

  private async paste() {
    const text = await navigator.clipboard.readText().catch(() => "");
    const at = this.active;
    const own = this.clipboard && this.clipboard.text === text ? this.clipboard : null;
    if (own) {
      // From this sheet: bring values, formulas and formatting along.
      const src = own.rect, ws = this.wb.worksheets[own.sheet];
      const states: CellState[][] = [];
      for (let r = src.r1; r <= src.r2; r++) {
        const row: CellState[] = [];
        for (let c = src.c1; c <= src.c2; c++) { const cell = ws.findCell(r, c); row.push({ value: cell ? clone(cell.value) : null, style: cell ? clone(cell.style) : {} }); }
        states.push(row);
      }
      const target = { r1: at.r, c1: at.c, r2: at.r + src.r2 - src.r1, c2: at.c + src.c2 - src.c1 };
      const changes: Change[] = [];
      const record = (sheet: number, r: number, c: number, st: CellState) => {
        const prev = this.sheet; this.sheet = sheet;
        const before = this.snapshot(r, c);
        this.apply(sheet, r, c, st);
        changes.push({ sheet, r, c, before, after: this.snapshot(r, c) });
        this.sheet = prev;
      };
      if (own.cut) for (let r = src.r1; r <= src.r2; r++) for (let c = src.c1; c <= src.c2; c++) record(own.sheet, r, c, { value: null, style: {} });
      for (let r = target.r1; r <= target.r2; r++) for (let c = target.c1; c <= target.c2; c++) {
        const st = states[r - target.r1][c - target.c1];
        const v: any = st.value;
        if (v && typeof v === "object" && "formula" in v) st.value = { formula: shiftFormula(v.formula, r - (src.r1 + r - target.r1) , c - (src.c1 + c - target.c1)) } as any;
        record(this.sheet, r, c, st);
      }
      this.clipboard = own.cut ? null : own;
      this.sel = target;
      this.push({ kind: "cells", changes });
      return;
    }
    if (!text) return;
    const rows = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((l) => l.split("\t"));
    const rect = { r1: at.r, c1: at.c, r2: at.r + rows.length - 1, c2: at.c + Math.max(...rows.map((r) => r.length)) - 1 };
    this.edit((r, c) => this.setValue(r, c, rows[r - rect.r1]?.[c - rect.c1] ?? ""), rect);
    this.sel = rect;
    this.draw();
  }

  // ------------------------------------------------------------------ menus

  private async cellMenu() {
    const item = (text: string, action: () => void, enabled = true) => ({ text, action, enabled });
    const sep = { item: "Separator" } as any;
    const menu = await Menu.new({ items: [
      item("Cut", () => this.copy(true)), item("Copy", () => this.copy(false)), item("Paste", () => void this.paste()),
      sep,
      item("Insert Row Above", () => this.rowsCols("insertRowAbove")), item("Insert Row Below", () => this.rowsCols("insertRowBelow")),
      item("Insert Column Left", () => this.rowsCols("insertColLeft")), item("Insert Column Right", () => this.rowsCols("insertColRight")),
      sep,
      item("Delete Rows", () => this.rowsCols("deleteRows")), item("Delete Columns", () => this.rowsCols("deleteCols")),
      sep,
      item("Clear Contents", () => this.edit((r, c) => { const cell = this.ws.findCell(r, c); if (cell) cell.value = null; })),
      item("Clear Formatting", () => this.edit((r, c) => { const cell = this.ws.findCell(r, c); if (cell) cell.style = {} as any; }), !this.isCsv),
      sep,
      item("Sort A to Z", () => this.sort(true)), item("Sort Z to A", () => this.sort(false)),
      item("Fit Column Width", () => this.autofit(this.active.c)),
    ] });
    await menu.popup();
  }

  private async sheetMenu(i: number, b: HTMLElement) {
    const menu = await Menu.new({ items: [
      { text: "Rename…", action: () => this.renameSheet(i, b) },
      { text: "Delete Sheet", enabled: this.wb.worksheets.length > 1, action: async () => {
        if (!(await ask(`Delete the sheet “${this.wb.worksheets[i].name}”? This can be undone only by not saving.`, { title: "Delete sheet?", kind: "warning", okLabel: "Delete", cancelLabel: "Cancel" }))) return;
        this.wb.removeWorksheet(this.wb.worksheets[i].id);
        this.markDirty();
        this.switchSheet(Math.max(0, i - 1));
      } },
    ] });
    await menu.popup();
  }

  private renameSheet(i: number, b: HTMLElement) {
    if (this.isCsv) return;
    b.contentEditable = "true";
    b.focus();
    getSelection()?.selectAllChildren(b);
    const done = (keep: boolean) => {
      b.contentEditable = "false";
      const name = (b.textContent ?? "").replace(/[\\/?*[\]:]/g, "").trim().slice(0, 31);
      if (keep && name && !this.wb.worksheets.some((w, j) => j !== i && w.name === name)) { this.wb.worksheets[i].name = name; this.markDirty(); }
      this.drawTabs();
      this.root.focus();
    };
    b.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); done(true); } if (e.key === "Escape") done(false); };
    b.onblur = () => done(true);
  }

  // ------------------------------------------------------------------ save

  private async save() {
    this.commitEdit(true);
    try {
      let out: Uint8Array;
      if (this.isCsv) {
        const ws = this.ws, rows: string[][] = [];
        for (let r = 1; r <= ws.rowCount; r++) { const row: string[] = []; for (let c = 1; c <= ws.columnCount; c++) row.push(this.display(r, c)); rows.push(row); }
        out = new TextEncoder().encode(toCsv(rows, this.sep));
      } else {
        // Store each formula's current result so other apps show values before recalculating.
        this.wb.worksheets.forEach((ws, s) => ws.eachRow((row) => row.eachCell((cell) => {
          const f = formulaOf(cell);
          if (f && !(cell.value as any)?.sharedFormula) {
            const res = this.valueAt(s, Number(cell.row), Number(cell.col));
            cell.value = { formula: f, result: typeof res === "string" && /^#/.test(res) ? { error: res } : res } as any;
          }
        })));
        this.wb.calcProperties = { ...(this.wb.calcProperties ?? {}), fullCalcOnLoad: true } as any;
        out = new Uint8Array(await this.wb.xlsx.writeBuffer());
      }
      await invoke<string>("write_bytes", out, { headers: { "x-path": encodeURIComponent(this.path) } });
      this.dirty = false;
      this.drawStatus();
      this.syncToolbar();
    } catch (err) {
      message(`The file was not saved: ${err}`, { title: "Could not save", kind: "error" });
    }
  }
}

// ------------------------------------------------------------------ helpers

function formulaOf(cell: ExcelJS.Cell): string | null {
  const v: any = cell.value;
  if (!v || typeof v !== "object") return null;
  if (typeof v.formula === "string") return v.formula;
  if (v.sharedFormula) { try { return (cell as any).formula ?? null; } catch { return null; } }
  return null;
}

function clone<T>(v: T): T {
  if (v === null || v === undefined || typeof v !== "object") return v;
  if (v instanceof Date) return new Date(v.getTime()) as any;
  return structuredClone(v);
}

function addr(p: Pos) { return colName(p.c - 1) + p.r; }

/** "1.234,56", "1,234.56", "1234.5", "-3" → number; anything else → null. */
export function parseNumber(t: string): number | null {
  const s = t.replace(/\s/g, "");
  if (!/^[-+]?[\d.,]+$/.test(s) || !/\d/.test(s)) return null;
  let norm = s;
  if (s.includes(",") && s.includes(".")) norm = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (s.includes(",")) norm = /,\d{3}$/.test(s) && !/^[-+]?0,/.test(s) && (s.match(/,/g)!.length > 1 || s.length > 5) ? s.replace(/,/g, "") : s.replace(",", ".");
  else if ((s.match(/\./g) ?? []).length > 1) norm = s.replace(/\./g, "");
  const n = Number(norm);
  return Number.isFinite(n) ? n : null;
}

/** Move relative references in a formula, as Excel does when a formula is pasted elsewhere. */
export function shiftFormula(f: string, dr: number, dc: number): string {
  return f.replace(/("[^"]*")|(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(])/g, (m, str, cAbs, col, rAbs, row) => {
    if (str) return m;
    const c = cAbs ? col : colName(Math.max(0, colIndex(col) + dc));
    const r = rAbs ? row : String(Math.max(1, Number(row) + dr));
    return `${cAbs}${c}${rAbs}${r}`;
  });
}

function argb(color: any, wb: ExcelJS.Workbook): string | null {
  if (!color) return null;
  if (color.argb && /^[0-9A-F]{8}$/i.test(color.argb)) return "#" + color.argb.slice(2);
  if (color.theme !== undefined) return themeColor(color.theme, color.tint ?? 0, wb);
  return null;
}

function styleCss(cell: ExcelJS.Cell, value: any, wb: ExcelJS.Workbook): string {
  let css = "";
  const f: any = cell.font;
  if (f) {
    if (f.name) css += `font-family:"${f.name.replace(/"/g, "")}",-apple-system,sans-serif;`;
    if (f.size) css += `font-size:${Math.round(f.size * 4 / 3)}px;`;
    if (f.bold) css += "font-weight:700;";
    if (f.italic) css += "font-style:italic;";
    const deco = [f.underline ? "underline" : "", f.strike ? "line-through" : ""].filter(Boolean).join(" ");
    if (deco) css += `text-decoration:${deco};`;
    const col = argb(f.color, wb);
    if (col) css += `color:${col};`;
  }
  const fill: any = cell.fill;
  if (fill?.type === "pattern" && fill.pattern !== "none") {
    const col = argb(fill.fgColor, wb) ?? argb(fill.bgColor, wb);
    if (col) css += `background:${col};`;
  }
  const a: any = cell.alignment ?? {};
  const h = a.horizontal ?? (typeof value === "number" ? "right" : typeof value === "boolean" || (typeof value === "string" && /^#/.test(value)) ? "center" : "left");
  css += `justify-content:${h === "center" || h === "centerContinuous" ? "center" : h === "right" ? "flex-end" : "flex-start"};`;
  css += `align-items:${a.vertical === "top" ? "flex-start" : a.vertical === "middle" ? "center" : "flex-end"};`;
  if (a.wrapText) css += "white-space:normal;";
  if (a.indent) css += `padding-left:${4 + a.indent * 10}px;`;
  const b: any = cell.border;
  if (b) for (const side of ["top", "right", "bottom", "left"]) {
    const s = b[side];
    if (!s?.style) continue;
    const w = s.style === "thick" ? 3 : s.style === "medium" || s.style.startsWith("medium") ? 2 : 1;
    const kind = /dash|dot/i.test(s.style) ? "dashed" : s.style === "double" ? "double" : "solid";
    css += `border-${side}:${s.style === "double" ? 3 : w}px ${kind} ${argb(s.color, wb) ?? "#000"};`;
  }
  return css;
}
