/**
 * An outline of a Tableau workbook (.twb) or data source (.tds) above its XML: data sources,
 * calculated fields with their formulas, parameters, worksheets and dashboards. Searchable;
 * clicking an item selects its element in the XML. The parser is a plain scan over the text
 * (no DOM), fast on workbooks of tens of megabytes, and unit tested.
 */
import { EditorView } from "@codemirror/view";

export interface Item { at: number; end: number }
export interface Source extends Item { name: string; caption: string; connection: string; table: string; calcs: number }
export interface Calc extends Item { name: string; caption: string; source: string; datatype: string; formula: string; raw: string }
export interface Param extends Item { name: string; caption: string; datatype: string; value: string; domain: string }
export interface Sheet extends Item { name: string }
export interface Board extends Item { name: string; story: boolean; sheets: string[] }
export interface Outline { sources: Source[]; calcs: Calc[]; params: Param[]; sheets: Sheet[]; boards: Board[] }

const ENT: Record<string, string> = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" };
export function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|quot|apos|lt|gt|amp);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENT[e.toLowerCase()] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    if (n === 13) return "";
    try { return String.fromCodePoint(n); } catch { return m; }
  });
}

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:.-]+)\s*=\s*(?:'([^']*)'|"([^"]*)")/g;
  for (let m; (m = re.exec(s)); ) out[m[1]] = decode(m[2] ?? m[3] ?? "");
  return out;
}

/** "[Sales]" → "Sales". */
const bare = (n: string) => n.replace(/^\[(.*)\]$/, "$1");

// Opening, self-closing and closing tags of the elements the outline needs. Quoted attribute
// values may contain ">", so they are matched whole.
const TAG = /<(\/?)(datasources|datasource|column|calculation|connection|relation|worksheet|dashboard|zone)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;

export function parseTwb(text: string, tds = false): Outline {
  const o: Outline = { sources: [], calcs: [], params: [], sheets: [], boards: [] };
  // The workbook's own data sources: its first <datasources> block. Worksheets repeat their
  // fields in blocks of their own, which must not count twice.
  let from = 0, to = text.length;
  if (!tds) {
    const a = text.indexOf("<datasources>");
    const ws = text.indexOf("<worksheets>");
    if (a >= 0 && (ws < 0 || a < ws)) { from = a; to = text.indexOf("</datasources>", a); if (to < 0) to = text.length; }
    else { from = to = -1; }
  }
  let ds: { name: string; caption: string; params: boolean; src: Source | null } | null = null;
  let col: { a: Record<string, string>; at: number; end: number } | null = null;
  let board: Board | null = null;
  TAG.lastIndex = 0;
  for (let m; (m = TAG.exec(text)); ) {
    const [whole, close, tag, body, self] = m;
    const at = m.index, end = at + whole.length;
    const inSources = at >= from && at < to;
    if (inSources) {
      if (tag === "datasource") {
        if (close) { ds = null; continue; }
        const a = attrs(body);
        const params = a.name === "Parameters";
        const src: Source | null = params ? null : { at, end, name: a.name ?? "", caption: a.caption ?? a.formatted_name ?? a.name ?? "", connection: "", table: "", calcs: 0 };
        if (src) o.sources.push(src);
        ds = self ? null : { name: a.name ?? "", caption: src?.caption ?? "Parameters", params, src };
        continue;
      }
      if (!ds) continue;
      if (tag === "connection" && !close && ds.src) {
        const c = attrs(body).class ?? "";
        // A federated connection wraps the real one: keep the first real class.
        if (c && c !== "federated" && !ds.src.connection) ds.src.connection = c;
        continue;
      }
      if (tag === "relation" && !close && ds.src && !ds.src.table) {
        const a = attrs(body);
        if (a.table) ds.src.table = a.table.replace(/^\[[^\]]*\]\./, "").replace(/^\[(.*)\]$/, "$1");
        else if (a.type === "text" || a.type === "table") ds.src.table = a.name ?? "";
        continue;
      }
      if (tag === "column") {
        if (close) { col = null; continue; }
        const a = attrs(body);
        if (ds.params && a["param-domain-type"]) {
          o.params.push({ at, end, name: a.name ?? "", caption: a.caption ?? bare(a.name ?? ""), datatype: a.datatype ?? "", value: a.value ?? "", domain: a["param-domain-type"] });
        }
        col = self ? null : { a, at, end };
        continue;
      }
      if (tag === "calculation" && col && !close && !ds.params) {
        const a = attrs(body);
        // Tableau's own fields ("Number of Records") are not yours: left out.
        if (a.class === "tableau" && a.formula !== undefined && !col.a["user:auto-column"]) {
          o.calcs.push({ at: col.at, end: col.end, name: col.a.name ?? "", caption: col.a.caption ?? bare(col.a.name ?? ""), source: ds.caption, datatype: col.a.datatype ?? "", formula: a.formula, raw: a.formula });
          if (ds.src) ds.src.calcs++;
        }
        continue;
      }
      continue;
    }
    if (tds) continue;
    if (tag === "worksheet" && !close) { o.sheets.push({ at, end, name: attrs(body).name ?? "" }); continue; }
    if (tag === "dashboard") {
      if (close) { board = null; continue; }
      const a = attrs(body);
      const b: Board = { at, end, name: a.name ?? "", story: a.type === "storyboard", sheets: [] };
      o.boards.push(b);
      board = self ? null : b;
      continue;
    }
    if (tag === "zone" && board && !close) {
      const n = attrs(body).name;
      if (n && !board.sheets.includes(n)) board.sheets.push(n);
    }
  }
  // Only zones that show a worksheet (filters and parameters carry other names).
  const names = new Set(o.sheets.map((s) => s.name));
  for (const b of o.boards) b.sheets = b.sheets.filter((s) => names.has(s));
  // [Calculation_123] → [Profit ratio], [Parameters].[Parameter 1] → [Parameters].[Growth].
  const nice = new Map<string, string>();
  for (const c of o.calcs) if (c.name && c.caption && `[${c.caption}]` !== c.name) nice.set(c.name, `[${c.caption}]`);
  for (const p of o.params) if (p.name && p.caption) nice.set(p.name, `[${p.caption}]`);
  if (nice.size) for (const c of o.calcs) c.formula = c.raw.replace(/\[[^\]\[]+\]/g, (n) => nice.get(n) ?? n);
  return o;
}

/** Lower case for search in Turkish and English: "IŞIK" finds "ışık", "Isik" finds "isik". */
export function fold(s: string): string {
  return s.toLocaleLowerCase("tr") + "\u0000" + s.toLowerCase();
}
export function matches(hay: string, q: string): boolean {
  if (!q) return true;
  const h = fold(hay);
  return h.includes(q.toLocaleLowerCase("tr")) || h.includes(q.toLowerCase());
}

// ------------------------------------------------------------------ the pane

const OPEN_KEY = "fawn-twb-outline";
const LIMIT = 300;
const svg = (d: string) => `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">${d}</svg>`;
const CHEV = svg('<path d="M6 3.5 10.5 8 6 12.5"/>');

type Group = { key: string; title: string; rows: { hay: string; item: Item; draw: (li: HTMLElement) => void }[] };

/**
 * Mount the outline above the editor in `host`. It re-reads the XML a moment after you stop
 * typing, and goes away with the editor (nothing to clean up).
 */
export function mountOutline(host: HTMLElement, view: EditorView, tds: boolean): void {
  const pane = document.createElement("div");
  pane.className = "twb-outline";
  const head = document.createElement("div");
  head.className = "twb-head";
  const toggle = document.createElement("button");
  toggle.className = "twb-toggle";
  toggle.innerHTML = `${CHEV}<span>Outline</span>`;
  const count = document.createElement("span");
  count.className = "twb-count";
  toggle.appendChild(count);
  const find = document.createElement("input");
  find.type = "search";
  find.placeholder = "Search names and formulas";
  find.spellcheck = false;
  find.setAttribute("aria-label", "Search the outline");
  head.append(toggle, find);
  const list = document.createElement("div");
  list.className = "twb-list";
  pane.append(head, list);
  host.insertBefore(pane, view.dom);

  const closedGroups = new Set<string>(JSON.parse(localStorage.getItem(OPEN_KEY + "-closed") ?? '["sheets","boards"]'));
  let open = localStorage.getItem(OPEN_KEY) !== "closed";
  const setOpen = (v: boolean) => {
    open = v;
    pane.classList.toggle("open", v);
    localStorage.setItem(OPEN_KEY, v ? "open" : "closed");
    if (v) draw();
  };
  toggle.onclick = () => setOpen(!open);

  let doc = view.state.doc;
  let outline = parseTwb(doc.toString(), tds);
  let changedAt = 0;
  const fresh = () => {
    if (view.state.doc !== doc) { doc = view.state.doc; outline = parseTwb(doc.toString(), tds); }
  };

  const go = (it: Item) => {
    fresh();
    const len = view.state.doc.length;
    if (it.at > len) return;
    view.dispatch({ selection: { anchor: it.at, head: Math.min(it.end, len) }, effects: EditorView.scrollIntoView(it.at, { y: "center" }) });
    view.focus();
  };

  const el = (tag: string, cls: string, text?: string) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const groups = (): Group[] => {
    const o = outline;
    return [
      { key: "calcs", title: "Calculated fields", rows: o.calcs.map((c) => ({ item: c, hay: `${c.caption}\n${c.source}\n${c.formula}\n${c.raw}`, draw: (li) => {
        const top = el("div", "twb-top");
        top.append(el("span", "twb-name", c.caption), el("span", "twb-meta", o.sources.length > 1 ? c.source : c.datatype));
        const f = el("pre", "twb-formula", c.formula.trim() || "(empty)");
        if (c.formula !== c.raw) f.title = c.raw;
        li.append(top, f);
      } })) },
      { key: "params", title: "Parameters", rows: o.params.map((p) => ({ item: p, hay: `${p.caption}\n${p.value}`, draw: (li) => {
        const top = el("div", "twb-top");
        top.append(el("span", "twb-name", p.caption), el("span", "twb-meta", [p.datatype, p.domain].filter(Boolean).join(" · ")));
        li.append(top);
        if (p.value) li.append(el("pre", "twb-formula", p.value));
      } })) },
      { key: "sources", title: "Data sources", rows: o.sources.map((s) => ({ item: s, hay: `${s.caption}\n${s.name}\n${s.table}\n${s.connection}`, draw: (li) => {
        const top = el("div", "twb-top");
        top.append(el("span", "twb-name", s.caption || s.name), el("span", "twb-meta", s.calcs ? `${s.calcs} calculation${s.calcs === 1 ? "" : "s"}` : ""));
        li.append(top);
        const sub = [s.connection, s.table].filter(Boolean).join(" · ");
        if (sub) li.append(el("div", "twb-sub", sub));
      } })) },
      { key: "sheets", title: "Worksheets", rows: o.sheets.map((s) => ({ item: s, hay: s.name, draw: (li) => li.append(el("span", "twb-name", s.name)) })) },
      { key: "boards", title: "Dashboards", rows: o.boards.map((b) => ({ item: b, hay: `${b.name}\n${b.sheets.join("\n")}`, draw: (li) => {
        const top = el("div", "twb-top");
        top.append(el("span", "twb-name", b.name), el("span", "twb-meta", b.story ? "Story" : `${b.sheets.length} sheet${b.sheets.length === 1 ? "" : "s"}`));
        li.append(top);
        if (b.sheets.length) li.append(el("div", "twb-sub", b.sheets.join(", ")));
      } })) },
    ];
  };

  function draw() {
    const o = outline;
    const parts = [o.calcs.length && `${o.calcs.length} calculations`, o.sheets.length && `${o.sheets.length} sheets`, o.boards.length && `${o.boards.length} dashboards`].filter(Boolean);
    count.textContent = parts.length ? parts.join(" · ") : "";
    if (!open) return;
    const q = find.value.trim();
    const out: HTMLElement[] = [];
    for (const g of groups()) {
      if (!g.rows.length) continue;
      const rows = q ? g.rows.filter((r) => matches(r.hay, q)) : g.rows;
      if (q && !rows.length) continue;
      const shut = !q && closedGroups.has(g.key);
      const sec = el("section", "twb-group" + (shut ? "" : " open"));
      const h = el("button", "twb-ghead");
      h.innerHTML = CHEV;
      h.append(el("span", "", g.title), el("span", "twb-n", q ? `${rows.length} of ${g.rows.length}` : String(g.rows.length)));
      h.onclick = () => {
        if (q) return;
        if (closedGroups.has(g.key)) closedGroups.delete(g.key); else closedGroups.add(g.key);
        localStorage.setItem(OPEN_KEY + "-closed", JSON.stringify([...closedGroups]));
        draw();
      };
      sec.appendChild(h);
      if (!shut) {
        const ul = el("ul", "");
        for (const r of rows.slice(0, LIMIT)) {
          const li = el("li", "twb-item");
          li.tabIndex = 0;
          r.draw(li);
          li.onclick = () => { li.classList.toggle("full"); go(r.item); };
          li.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); go(r.item); } };
          ul.appendChild(li);
        }
        if (rows.length > LIMIT) ul.appendChild(el("li", "twb-more", `${rows.length - LIMIT} more. Search to narrow the list.`));
        sec.appendChild(ul);
      }
      out.push(sec);
    }
    if (!out.length) out.push(el("div", "twb-empty", q ? "Nothing matches." : tds ? "No fields found in this data source." : "No data sources, sheets or dashboards found."));
    list.replaceChildren(...out);
  }

  let t = 0;
  find.oninput = () => { clearTimeout(t); t = window.setTimeout(draw, 120); };
  find.onkeydown = (e) => { if (e.key === "Escape") { find.value = ""; draw(); view.focus(); } };

  // Re-read after edits, once typing pauses; stop when the editor is gone.
  const timer = window.setInterval(() => {
    if (!pane.isConnected) return clearInterval(timer);
    if (view.state.doc === doc) { changedAt = 0; return; }
    if (!changedAt) { changedAt = Date.now(); return; }
    if (Date.now() - changedAt < 800 || document.hidden) return;
    changedAt = 0;
    fresh();
    draw();
  }, 400);

  pane.classList.toggle("open", open);
  draw();
}
