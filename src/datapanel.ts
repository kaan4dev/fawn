/**
 * The data panel: write SQL against SQLite files, the project's CSV and Excel files, ClickHouse
 * or PostgreSQL, see the result, copy it or open it in the spreadsheet editor. Loaded on use.
 */
import { invoke } from "@tauri-apps/api/core";
import { message, open as pickFile } from "@tauri-apps/plugin-dialog";
import { EditorView, keymap, drawSelection, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { sql as sqlLang } from "@codemirror/lang-sql";
import type { Tabs, Workspace, Connection } from "./tabs";
import { pretty } from "./tabs";

interface Result { columns: string[]; rows: (string | null)[][]; truncated: boolean; ms: number }
type Source =
  | { kind: "sqlite"; path: string }
  | { kind: "files"; tables: { name: string; path?: string; csv?: string }[] }
  | ({ kind: "clickhouse" | "postgres" } & Connection);

const DATA_FILE = /\.(csv|tsv|xlsx|xlsm|sqlite|sqlite3|db)$/i;
export const isDataFile = (p: string) => DATA_FILE.test(p);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const stem = (p: string) => (p.split("/").pop() ?? p).replace(/\.[^.]+$/, "");

/** A .sql file run from the preview (⌘R): its text, once. */
function takeSqlStart(): string {
  const v = localStorage.getItem("fawn-sql-start") || "";
  localStorage.removeItem("fawn-sql-start");
  return v.trim() ? v : "";
}

export function buildDataPanel(host: HTMLElement, ws: Workspace, tabs: Tabs, openFile: (p: string) => void, start?: string) {
  host.classList.add("datap");
  const lastSql = (key: string) => localStorage.getItem(`fawn.sql.${ws.root}.${key}`) ?? "";
  const keepSql = (key: string, v: string) => localStorage.setItem(`fawn.sql.${ws.root}.${key}`, v);

  // ----- source picker -----
  const top = el("div", "dtop");
  const pick = el("select", "dsel");
  const ro = el("label", "dro");
  const roBox = el("input"); roBox.type = "checkbox"; roBox.checked = true;
  ro.append(roBox, el("span", "", "Read only"));
  ro.title = "On: the query cannot change data (SQLite opens read-only, ClickHouse readonly=1, PostgreSQL READ ONLY transaction).";
  const addConn = el("button", "pbtn quiet", "Add Connection…");
  top.append(pick, ro, addConn);
  const fileBox = el("div", "dfiles");
  const editorHost = el("div", "deditor");
  const actions = el("div", "ractions");
  const run = el("button", "pbtn primary", "Run  ⌘↵");
  const status = el("span", "odim dstatus");
  const copyBtn = el("button", "pbtn quiet", "Copy");
  const sheetBtn = el("button", "pbtn quiet", "Open in Spreadsheet");
  copyBtn.disabled = sheetBtn.disabled = true;
  actions.append(run, status, copyBtn, sheetBtn);
  const out = el("div", "dout");
  const form = el("div", "dform hidden");
  host.append(top, form, fileBox, editorHost, actions, out);

  let files: string[] = [];
  let chosenFiles = new Set<string>(start && !/\.(sqlite3?|db)$/i.test(start) ? [start] : []);
  let sqlitePath = start && /\.(sqlite3?|db)$/i.test(start) ? start : "";
  let result: Result | null = null;

  const sourceKey = () => pick.value;
  const drawPick = () => {
    pick.replaceChildren();
    const opt = (v: string, label: string) => Object.assign(el("option", "", label), { value: v });
    pick.append(opt("files", "Files in this project (CSV, Excel)"), opt("sqlite", sqlitePath ? `SQLite: ${stem(sqlitePath)}` : "SQLite file…"));
    ws.connections.forEach((c, i) => pick.appendChild(opt(`conn:${i}`, `${c.name} (${c.kind === "clickhouse" ? "ClickHouse" : "PostgreSQL"})`)));
    pick.value = sqlitePath ? "sqlite" : "files";
  };

  const drawFiles = async () => {
    fileBox.replaceChildren();
    if (sourceKey() !== "files") { fileBox.classList.add("hidden"); return; }
    fileBox.classList.remove("hidden");
    if (!files.length) files = (await invoke<string[]>("list_files", { root: ws.root })).filter((f) => /\.(csv|tsv|xlsx|xlsm)$/i.test(f)).slice(0, 400);
    if (!files.length) { fileBox.appendChild(el("p", "odim", "No CSV or Excel files in this project.")); return; }
    fileBox.appendChild(el("p", "odim", "Tick the files to query. Each becomes a table named after it; Excel sheets become file_sheet."));
    for (const f of files) {
      const l = el("label", "dfile");
      const c = el("input"); c.type = "checkbox"; c.checked = chosenFiles.has(f);
      c.onchange = () => { c.checked ? chosenFiles.add(f) : chosenFiles.delete(f); };
      const name = el("span", "mono", "");
      invoke<string>("data_table_name", { name: stem(f) }).then((t) => (name.textContent = t));
      l.append(c, name, el("span", "odim", f.startsWith(ws.root + "/") ? f.slice(ws.root.length + 1) : pretty(f)));
      fileBox.appendChild(l);
    }
  };

  // ----- SQL editor -----
  const editor = new EditorView({
    parent: editorHost,
    state: EditorState.create({
      doc: takeSqlStart() || lastSql("files") || (start ? `select *\nfrom ${stem(start).toLowerCase().replace(/[^a-z0-9]/g, "_")}\nlimit 100` : "select 1"),
      extensions: [
        lineNumbers(), highlightSpecialChars(), drawSelection(), history(), sqlLang(), syntaxHighlighting(defaultHighlightStyle),
        keymap.of([{ key: "Mod-Enter", preventDefault: true, run: () => { void runQuery(); return true; } }, ...defaultKeymap, ...historyKeymap]),
        EditorView.theme({ "&": { fontSize: "13px", backgroundColor: "var(--ink)", borderRadius: "8px" }, ".cm-content": { fontFamily: "var(--mono)", caretColor: "#e7e5e1" }, ".cm-gutters": { backgroundColor: "transparent", border: "none", color: "#5d5c59" }, "&.cm-focused": { outline: "1px solid rgba(255,255,255,.15)" } }, { dark: true }),
      ],
    }),
  });

  pick.onchange = async () => {
    if (pick.value === "sqlite" && !sqlitePath) {
      const f = await pickFile({ title: "Choose a SQLite database", defaultPath: ws.root, filters: [{ name: "SQLite", extensions: ["sqlite", "sqlite3", "db"] }] });
      if (typeof f === "string") { sqlitePath = f; drawPick(); pick.value = "sqlite"; } else { pick.value = "files"; }
    }
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: lastSql(sourceKey()) || editor.state.doc.toString() } });
    void drawFiles();
  };

  // ----- connections -----
  addConn.onclick = () => drawForm();
  function drawForm() {
    form.classList.toggle("hidden");
    if (form.classList.contains("hidden")) return;
    form.replaceChildren();
    const f = (label: string, input: HTMLElement) => { const l = el("label", "wfield"); l.append(el("span", "", label), input); form.appendChild(l); return input; };
    const kind = f("Database", Object.assign(el("select"), {})) as HTMLSelectElement;
    kind.append(Object.assign(el("option", "", "ClickHouse"), { value: "clickhouse" }), Object.assign(el("option", "", "PostgreSQL"), { value: "postgres" }));
    const name = f("Name", Object.assign(el("input"), { placeholder: "Ford ClickHouse" })) as HTMLInputElement;
    const addr = f("Address", Object.assign(el("input"), { placeholder: "https://host:8443", spellcheck: false })) as HTMLInputElement;
    const db = f("Database name", Object.assign(el("input"), { placeholder: "default", spellcheck: false })) as HTMLInputElement;
    const user = f("User", Object.assign(el("input"), { placeholder: "default", spellcheck: false })) as HTMLInputElement;
    const password = f("Password", Object.assign(el("input"), { type: "password", autocomplete: "off", placeholder: "Kept in the macOS Keychain" })) as HTMLInputElement;
    const tls = el("label", "wcheck"); const tlsBox = el("input"); tlsBox.type = "checkbox"; tlsBox.checked = true; tls.append(tlsBox, el("span", "", "Encrypted connection (TLS)"));
    form.appendChild(tls);
    kind.onchange = () => { addr.placeholder = kind.value === "clickhouse" ? "https://host:8443" : "host or host:5432"; tls.classList.toggle("hidden", kind.value === "clickhouse"); };
    kind.onchange(new Event("change"));
    const save = el("button", "pbtn primary", "Save Connection");
    save.onclick = async () => {
      if (!name.value.trim() || !addr.value.trim() || !user.value.trim()) return message("Name, address and user are needed.", { title: "Connection" });
      // The password goes straight to the Keychain; the connection only remembers the item's name.
      let secret: string | undefined;
      if (password.value) {
        secret = `FAWN_DB_${Date.now()}`;
        try { await invoke("secret_set", { root: ws.root, name: secret, value: password.value }); }
        catch (e) { return message(String(e), { title: "Connection" }); }
        password.value = "";
      }
      const c: Connection = kind.value === "clickhouse"
        ? { name: name.value.trim(), kind: "clickhouse", url: addr.value.trim(), database: db.value.trim() || undefined, user: user.value.trim(), secret }
        : { name: name.value.trim(), kind: "postgres", host: addr.value.trim().split(":")[0], port: Number(addr.value.split(":")[1]) || 5432, database: db.value.trim() || "postgres", user: user.value.trim(), secret, tls: tlsBox.checked };
      ws.connections.push(c);
      tabs.save();
      form.classList.add("hidden");
      drawPick();
      pick.value = `conn:${ws.connections.length - 1}`;
      void pick.onchange?.(new Event("change"));
    };
    form.appendChild(save);
  }

  // ----- run -----
  async function source(): Promise<Source | null> {
    const k = sourceKey();
    if (k === "sqlite") return sqlitePath ? { kind: "sqlite", path: sqlitePath } : null;
    if (k.startsWith("conn:")) { const c = ws.connections[Number(k.slice(5))]; return c ? { ...c, kind: c.kind } : null; }
    const tables: { name: string; path?: string; csv?: string }[] = [];
    for (const f of chosenFiles) {
      if (/\.(csv)$/i.test(f)) tables.push({ name: stem(f), path: f });
      else {
        // Excel and TSV: turn each sheet into CSV text first.
        const { parseCsv, toCsv } = await import("./sheet");
        if (/\.tsv$/i.test(f)) { const text = new TextDecoder().decode(await invoke<ArrayBuffer>("read_bytes", { path: f })); tables.push({ name: stem(f), csv: toCsv(parseCsv(text, "\t")) }); continue; }
        const ExcelJS = (await import("exceljs")).default;
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(await invoke<ArrayBuffer>("read_bytes", { path: f }));
        for (const sh of wb.worksheets) {
          const rows: string[][] = [];
          sh.eachRow({ includeEmpty: false }, (row) => { const r: string[] = []; row.eachCell({ includeEmpty: true }, (c, i) => { r[i - 1] = c.text ?? ""; }); rows.push(Array.from(r, (v) => v ?? "")); });
          tables.push({ name: wb.worksheets.length > 1 ? `${stem(f)}_${sh.name}` : stem(f), csv: toCsv(rows) });
        }
      }
    }
    return tables.length ? { kind: "files", tables } : null;
  }

  async function runQuery() {
    const sql = editor.state.doc.toString();
    keepSql(sourceKey(), sql);
    const src = await source();
    if (!src) { status.textContent = sourceKey() === "files" ? "Tick at least one file above." : "Choose a source."; return; }
    run.disabled = true;
    status.textContent = "Running…";
    try {
      result = await invoke<Result>("data_query", { q: { root: ws.root, source: src, sql, readOnly: roBox.checked } });
      status.textContent = `${result.rows.length.toLocaleString()}${result.truncated ? "+" : ""} row${result.rows.length === 1 ? "" : "s"} in ${result.ms} ms${result.truncated ? " (first 10,000)" : ""}`;
      drawResult();
    } catch (e) {
      result = null;
      status.textContent = "";
      out.replaceChildren(el("pre", "derror", String(e)));
    } finally { run.disabled = false; copyBtn.disabled = sheetBtn.disabled = !result?.columns.length; }
  }
  run.onclick = () => void runQuery();

  function drawResult() {
    if (!result) return;
    if (!result.columns.length) { out.replaceChildren(el("p", "odim", "The query ran and returned no table.")); return; }
    const table = el("table", "dtable");
    const head = el("tr");
    result.columns.forEach((c) => head.appendChild(el("th", "", c)));
    table.appendChild(head);
    for (const r of result.rows.slice(0, 2000)) {
      const tr = el("tr");
      r.forEach((v) => { const td = el("td", v === null ? "null" : /^-?\d+(\.\d+)?$/.test(v) ? "num" : "", v ?? "NULL"); tr.appendChild(td); });
      table.appendChild(tr);
    }
    out.replaceChildren(table);
    if (result.rows.length > 2000) out.appendChild(el("p", "odim", `Showing 2,000 of ${result.rows.length.toLocaleString()} rows. Open in Spreadsheet to see all.`));
  }

  copyBtn.onclick = () => {
    if (!result) return;
    const tsv = [result.columns, ...result.rows.map((r) => r.map((v) => v ?? ""))].map((r) => r.map((v) => v.replace(/[\t\n]/g, " ")).join("\t")).join("\n");
    void invoke("clipboard_write", { text: tsv }).then(() => (status.textContent = "Copied. Paste into Excel, Sheets or the spreadsheet editor."));
  };
  sheetBtn.onclick = async () => {
    if (!result) return;
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    const sh = wb.addWorksheet("Result");
    sh.addRow(result.columns).font = { bold: true };
    for (const r of result.rows) sh.addRow(r.map((v) => (v !== null && /^-?\d+(\.\d+)?$/.test(v) && v.length < 16 ? Number(v) : v)));
    sh.views = [{ state: "frozen", ySplit: 1 }];
    const path = await invoke<string>("export_path", { ext: "xlsx" });
    const { writeBytes } = await import("./office");
    await writeBytes(path, await wb.xlsx.writeBuffer());
    openFile(path);
  };

  drawPick();
  void drawFiles();
  editor.focus();
}
