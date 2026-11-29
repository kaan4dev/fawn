import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as pickFolder, ask } from "@tauri-apps/plugin-dialog";
import { Menu } from "@tauri-apps/api/menu";
import { Tabs, Tab, Workspace, pretty, yolo, setYolo, isAppShortcut, quotePath, tilde, basename } from "./tabs";
import { FileTree } from "./explorer";
import { Preview } from "./preview";
import { icon, hydrateIcons } from "./icons";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
hydrateIcons();

const app = $("app");
const tabs = new Tabs($("terminals"));
const tree = new FileTree($("files"));
const preview = new Preview($("preview-body"), $("preview-name"), $("pv-mode"),
  ["pv-insert", "pv-reveal", "pv-open"].map((id) => $(id)));

// Layout: projects (folders) across the top, the current project's terminals down the left.
let renaming = false;
let dragging = false;
let lastProjSig = "";
let lastTermSig = "";

function signal(s: string) { return s ? `<span class="sig ${s}"></span>` : ""; }
const KIND_ICON = { shell: "terminal", claude: "claude", codex: "codex" } as const;

function render() {
  if (renaming || dragging) return;
  renderProjects();
  renderTerminals();
}

// ---------- top: projects ----------
function renderProjects() {
  const sig = tabs.workspaces.map((w) => [w.id, w.name, w === tabs.activeWs, tabs.wsStatus(w)].join(":")).join("|");
  if (sig === lastProjSig) return;
  lastProjSig = sig;
  $("tabstrip").replaceChildren(...tabs.workspaces.map((w, i) => projectTab(w, i)));
}

function projectTab(w: Workspace, i: number): HTMLElement {
  const current = w === tabs.activeWs;
  const el = document.createElement("div");
  el.className = "tab" + (current ? " active" : "");
  el.setAttribute("role", "tab");
  el.setAttribute("aria-selected", String(current));
  el.title = pretty(w.root) + (i < 9 ? `\n⌘${i + 1}` : "") + "\nDouble-click to rename, right-click for more";
  el.innerHTML = `${signal(current ? "" : tabs.wsStatus(w))}<span class="tname"></span><button class="x" title="Close project">${icon("close", 12)}</button>`;
  const name = el.querySelector<HTMLElement>(".tname")!;
  name.textContent = w.name;

  el.onclick = (e) => {
    if (suppressClick) return;
    if ((e.target as HTMLElement).closest(".x")) closeProject(w); else if (!current) tabs.switchWs(w);
  };
  el.onauxclick = (e) => { if (e.button === 1) closeProject(w); };
  name.ondblclick = (e) => { e.stopPropagation(); inlineEdit(name, (v) => tabs.renameWs(w, v)); };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    popup([
      { text: "New Terminal", action: () => { tabs.switchWs(w); tabs.open(undefined, null, true, w); } },
      { text: AGENT.claude, items: agentItems("claude", w) },
      { text: AGENT.codex, items: agentItems("codex", w) },
      null,
      { text: "Rename…", action: () => inlineEdit(name, (v) => tabs.renameWs(w, v)) },
      { text: "Reveal in Finder", action: () => invoke("reveal_in_finder", { path: w.root }) },
      null,
      { text: "Close Project", action: () => closeProject(w) },
    ]);
  };
  el.onpointerdown = (e) => startDrag(e, el, "x", "#tabstrip .tab", (from, to, after) => {
    tabs.moveWs(tabs.workspaces[from], tabs.workspaces[to], after);
  });
  return el;
}

// ---------- left: this project's terminals ----------
function renderTerminals() {
  const ws = tabs.activeWs;
  const list = tabs.wsTabs(ws);
  const sig = [ws.id, ws.name, ws.root, ...list.map((t) => [t.key, tabs.title(t), tabs.effectiveKind(t), t.cwd, tabs.status(t), t === tabs.active].join(":"))].join("|");
  if (sig === lastTermSig) return;
  lastTermSig = sig;

  $("proj-name").textContent = ws.name;
  $("proj-path").textContent = pretty(ws.root);
  const k = tabs.active ? tabs.effectiveKind(tabs.active) : "shell";
  for (const kind of ["claude", "codex"] as const) {
    const a = tabs.agentState(ws, kind);
    const b = $(`btn-${kind}`);
    b.className = ["launch", a.has ? "has" : "", k === kind ? "on" : "", a.status].filter(Boolean).join(" ");
  }
  $("terms").replaceChildren(...list.map((t, i) => termRow(t, i)));
}

function termRow(t: Tab, i: number): HTMLElement {
  const li = document.createElement("li");
  const kind = tabs.effectiveKind(t);
  li.className = "term-row " + kind + (t === tabs.active ? " active" : "");
  li.title = pretty(t.cwd) + (i < 9 ? `\n⌃${i + 1}` : "") + "\nDouble-click to rename, right-click for more";
  li.innerHTML = `${icon(KIND_ICON[kind], 14)}<span class="tname"></span>${signal(tabs.status(t))}
    <span class="tkey"></span><button class="x" title="Close terminal (⌘W)">${icon("close", 12)}</button>
    <span class="tpath"><bdi></bdi></span>`;
  const name = li.querySelector<HTMLElement>(".tname")!;
  name.textContent = tabs.title(t);
  // The path only earns its place once the terminal has left the project folder.
  if (t.cwd === t.ws.root) li.querySelector(".tpath")!.remove();
  else li.querySelector("bdi")!.textContent = tilde(t.cwd).replace(tilde(t.ws.root), "").replace(/^\//, "") || tilde(t.cwd);
  li.querySelector(".tkey")!.textContent = i < 9 ? `⌃${i + 1}` : "";

  li.onclick = (e) => {
    if (suppressClick) return;
    if ((e.target as HTMLElement).closest(".x")) closeTab(t); else tabs.activate(t);
  };
  li.onauxclick = (e) => { if (e.button === 1) closeTab(t); };
  name.ondblclick = (e) => { e.stopPropagation(); inlineEdit(name, (v) => tabs.renameTab(t, v)); };
  li.oncontextmenu = (e) => {
    e.preventDefault();
    const others = tabs.workspaces.filter((w) => w !== t.ws);
    popup([
      { text: "Rename…", action: () => inlineEdit(name, (v) => tabs.renameTab(t, v)) },
      { text: "Duplicate", action: () => tabs.duplicate(t) },
      ...(others.length ? [{ text: "Move to Project", items: others.map((w) => ({ text: w.name, action: () => tabs.moveToWs(t, w) })) }] : []),
      null,
      { text: "Close Terminal", action: () => closeTab(t) },
      { text: "Close Other Terminals", enabled: tabs.wsTabs(t.ws).length > 1, action: () => closeOthers(t) },
    ]);
  };
  li.onpointerdown = (e) => startDrag(e, li, "y", "#terms .term-row", (from, to, after) => {
    const list = tabs.wsTabs();
    tabs.move(list[from], list[to], after);
  });
  return li;
}

// ---------- closing, with a native confirmation when something is running ----------
async function closeTab(t: Tab) {
  if (tabs.isBusy(t) && !(await ask(`“${tabs.title(t)}” is still running ${t.fg}. Closing the terminal will stop it.`,
    { title: "Close terminal?", kind: "warning", okLabel: "Close Terminal", cancelLabel: "Cancel" }))) return;
  tabs.close(t);
}
async function closeOthers(keep: Tab) {
  const others = tabs.wsTabs(keep.ws).filter((t) => t !== keep);
  const busy = others.filter((t) => tabs.isBusy(t)).length;
  if (busy && !(await ask(`${busy} of them ${busy === 1 ? "is" : "are"} still running something. Closing will stop ${busy === 1 ? "it" : "them"}.`,
    { title: `Close ${others.length} other terminals?`, kind: "warning", okLabel: "Close Terminals", cancelLabel: "Cancel" }))) return;
  tabs.closeOthers(keep);
}
async function closeProject(w: Workspace) {
  const list = tabs.wsTabs(w);
  const busy = list.filter((t) => tabs.isBusy(t)).length;
  if ((list.length > 1 || busy) && !(await ask(
    `This closes its ${list.length} terminal${list.length === 1 ? "" : "s"}${busy ? `, ${busy} still running` : ""}. The folder itself is not touched.`,
    { title: `Close “${w.name}”?`, kind: "warning", okLabel: "Close Project", cancelLabel: "Cancel" }))) return;
  tabs.closeWs(w);
}

const AGENT = { claude: "Claude", codex: "Codex" } as const;
function agentItems(kind: "claude" | "codex", w: Workspace): Item[] {
  return [
    { text: "New Session", action: () => tabs.goAI(kind, true, w, "new") },
    { text: "Continue Last Session", action: () => tabs.goAI(kind, true, w, "continue") },
    { text: "Choose a Session…", action: () => tabs.goAI(kind, true, w, "pick") },
    null,
    { text: kind === "claude" ? "Skip Permissions" : "YOLO (Skip Approvals and Sandbox)", checked: yolo(kind), action: () => setYolo(kind, !yolo(kind)) },
  ];
}
function agentMenu(kind: "claude" | "codex", w: Workspace) { popup(agentItems(kind, w)); }

// ---------- native context menus ----------
type Item = { text: string; action?: () => void; enabled?: boolean; checked?: boolean; items?: Item[] } | null;
async function popup(items: Item[]) {
  const build = (list: Item[]): any[] => list.map((it) => it === null
    ? { item: "Separator" }
    : it.items ? { text: it.text, items: build(it.items) }
    : it.checked !== undefined ? { text: it.text, checked: it.checked, action: it.action }
    : { text: it.text, enabled: it.enabled ?? true, action: it.action });
  const menu = await Menu.new({ items: build(items) });
  await menu.popup();
}

// ---------- drag to reorder (projects across, terminals down) ----------
let suppressClick = false;
function startDrag(down: PointerEvent, el: HTMLElement, axis: "x" | "y", selector: string,
                   commit: (from: number, to: number, after: boolean) => void) {
  if (down.button !== 0 || (down.target as HTMLElement).closest(".x") || renaming) return;
  const p0 = axis === "x" ? down.clientX : down.clientY;
  const siblings = () => Array.from(document.querySelectorAll<HTMLElement>(selector));
  let drop: { to: number; after: boolean } | null = null;
  const clear = () => siblings().forEach((s) => s.classList.remove("drop-before", "drop-after"));
  const move = (e: PointerEvent) => {
    if (!dragging) {
      if (Math.abs((axis === "x" ? e.clientX : e.clientY) - p0) < 5) return;
      dragging = true;
      el.classList.add("dragging");
    }
    const over = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>(selector);
    clear();
    drop = null;
    if (!over || over === el) return;
    const r = over.getBoundingClientRect();
    const after = axis === "x" ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
    over.classList.add(after ? "drop-after" : "drop-before");
    drop = { to: siblings().indexOf(over), after };
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    if (!dragging) return;
    const from = siblings().indexOf(el);
    dragging = false;
    clear();
    el.classList.remove("dragging");
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
    lastProjSig = lastTermSig = "";
    if (drop && from >= 0) commit(from, drop.to, drop.after);
    render();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
}

function inlineEdit(el: HTMLElement, commit: (value: string) => void) {
  renaming = true;
  el.contentEditable = "true";
  el.focus();
  getSelection()?.selectAllChildren(el);
  const done = (keep: boolean) => {
    if (!renaming) return;
    renaming = false;
    el.contentEditable = "false";
    if (keep) commit(el.textContent ?? "");
    lastProjSig = lastTermSig = "";
    render();
    tabs.active?.term.focus();
  };
  el.onkeydown = (k) => {
    k.stopPropagation();
    if (k.key === "Enter") { k.preventDefault(); done(true); }
    else if (k.key === "Escape") done(false);
  };
  el.onblur = () => done(true);
}

async function addProject() {
  const dir = await pickFolder({ directory: true, defaultPath: tabs.activeWs?.root, title: "Add project" });
  if (typeof dir === "string") tabs.addWorkspace(basename(dir), dir);
}

// ---------- preview: only on screen while a file is open ----------
function showPreview(path: string | null) {
  app.classList.toggle("no-preview", !path);
  tree.select(path);
  if (path === preview.path) return;
  if (path) preview.show(path); else preview.clear();
  requestAnimationFrame(() => tabs.active?.fit.fit());
}
function closePreview() {
  if (tabs.active) tabs.active.previewPath = null;
  showPreview(null);
  tabs.save();
  tabs.active?.term.focus();
}

let treeRoot = "";
tabs.onChange = () => {
  render();
  const ws = tabs.activeWs;
  if (ws && ws.root !== treeRoot) {
    treeRoot = ws.root;
    tree.setRoot(ws.root, ws.expanded, tabs.active?.previewPath ?? null);
  }
};
tabs.onSwitch = (t) => showPreview(t.previewPath);

// ---------- controls ----------
$("btn-newtab").onclick = addProject;
$("tabstrip").ondblclick = (e) => { if (e.target === e.currentTarget) addProject(); };
// Click: jump to this project's agent. If there is none (or with ⌥ / right-click), ask how to start it.
for (const kind of ["claude", "codex"] as const) {
  const b = $(`btn-${kind}`);
  b.onclick = (e) => {
    if (!e.altKey && tabs.agentState(tabs.activeWs, kind).has) tabs.goAI(kind);
    else agentMenu(kind, tabs.activeWs);
  };
  b.oncontextmenu = (e) => { e.preventDefault(); agentMenu(kind, tabs.activeWs); };
}
$("btn-term").onclick = () => tabs.open();
$("proj-path").onclick = () => invoke("reveal_in_finder", { path: tabs.activeWs.root });
$("btn-hidden").onclick = async () => {
  await tree.setHidden(!tree.hidden);
  $("btn-hidden").classList.toggle("on", tree.hidden);
  $("btn-hidden").title = tree.hidden ? "Hide hidden files" : "Show hidden files";
};
$("btn-collapse").onclick = () => tree.collapseAll();
tree.onExpandChange = () => tabs.save();
tree.onFile = (p) => {
  if (tabs.active) tabs.active.previewPath = p;
  showPreview(p);
  tabs.save();
};
tree.onInsert = (p) => tabs.insert(quotePath(p) + " ");
tree.onContext = (_e, p, dir) => popup([
  ...(dir ? [] : [{ text: "Preview", action: () => tree.onFile(p) }, { text: "Open", action: () => invoke("open_external", { path: p }) }]),
  { text: "Reveal in Finder", action: () => invoke("reveal_in_finder", { path: p }) },
  null,
  { text: "Type Path in Terminal", action: () => tabs.insert(quotePath(p) + " ") },
  { text: "Copy Path", action: () => navigator.clipboard.writeText(p) },
  ...(dir ? [null, { text: "New Terminal Here", action: () => tabs.open(p) }, { text: "Add as Project", action: () => tabs.addWorkspace(basename(p), p) }] : []),
]);

$("pv-insert").onclick = () => preview.path && tabs.insert(quotePath(preview.path) + " ");
$("pv-reveal").onclick = () => preview.path && invoke("reveal_in_finder", { path: preview.path });
$("pv-open").onclick = () => preview.path && invoke("open_external", { path: preview.path });
$("pv-close").onclick = closePreview;
// Esc closes the preview, but never while typing in a terminal (vim, Claude... need Esc).
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || app.classList.contains("no-preview")) return;
  if ((e.target as HTMLElement).closest(".term, [contenteditable='true'], #palette")) return;
  closePreview();
});

// Finder → terminal drop types the quoted paths, like Terminal.app.
getCurrentWebview().onDragDropEvent((e) => {
  if (e.payload.type === "drop" && e.payload.paths.length) tabs.insert(e.payload.paths.map(quotePath).join(" ") + " ");
});

// ---------- resizable panel / split ----------
function dragResize(handle: HTMLElement, onMove: (e: MouseEvent) => void) {
  handle.addEventListener("mousedown", (down) => {
    down.preventDefault();
    handle.classList.add("drag-on");
    const up = () => {
      handle.classList.remove("drag-on");
      removeEventListener("mousemove", onMove);
      removeEventListener("mouseup", up);
      tabs.active?.fit.fit();
    };
    addEventListener("mousemove", onMove);
    addEventListener("mouseup", up);
  });
}
const savedSide = localStorage.getItem("fawn.sideW");
if (savedSide) document.documentElement.style.setProperty("--side-w", savedSide);
dragResize($("side-splitter"), (e) => {
  const w = Math.max(180, Math.min(420, e.clientX)) + "px";
  document.documentElement.style.setProperty("--side-w", w);
  localStorage.setItem("fawn.sideW", w);
});
const savedW = localStorage.getItem("fawn.panelW");
if (savedW) document.documentElement.style.setProperty("--panel-w", savedW);
dragResize($("splitter"), (e) => {
  const w = Math.max(260, Math.min(window.innerWidth - 560, window.innerWidth - e.clientX)) + "px";
  document.documentElement.style.setProperty("--panel-w", w);
  localStorage.setItem("fawn.panelW", w);
});

// ---------- go to tab (⌘P) ----------
const palette = $("palette");
const pInput = $<HTMLInputElement>("palette-input");
let pItems: Tab[] = [];
let pSel = 0;

function openPalette() {
  palette.classList.remove("hidden");
  pInput.value = "";
  pSel = 0;
  renderPalette();
  pInput.focus();
}
function closePalette() { palette.classList.add("hidden"); tabs.active?.term.focus(); }
function renderPalette() {
  const q = pInput.value.toLowerCase().trim();
  pItems = tabs.tabs.filter((t) => `${t.ws.name} ${tabs.title(t)} ${t.cwd}`.toLowerCase().includes(q));
  pSel = Math.min(pSel, Math.max(0, pItems.length - 1));
  const list = $("palette-list");
  if (!pItems.length) {
    list.innerHTML = `<li class="none">No tab matches “${q.replace(/[<&]/g, "")}”</li>`;
    return;
  }
  list.replaceChildren(...pItems.map((t, i) => {
    const li = document.createElement("li");
    if (i === pSel) li.className = "sel";
    li.innerHTML = `<span class="what"></span><span class="where"></span>`;
    li.children[0].textContent = `${tabs.title(t)} in ${t.ws.name}`;
    li.children[1].textContent = pretty(t.cwd);
    li.onmousedown = (e) => { e.preventDefault(); closePalette(); tabs.activate(t); };
    return li;
  }));
}
pInput.addEventListener("input", () => { pSel = 0; renderPalette(); });
pInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { pSel = Math.min(pSel + 1, pItems.length - 1); renderPalette(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { pSel = Math.max(pSel - 1, 0); renderPalette(); e.preventDefault(); }
  else if (e.key === "Enter") { const t = pItems[pSel]; closePalette(); if (t) tabs.activate(t); }
  else if (e.key === "Escape") closePalette();
});
pInput.addEventListener("blur", () => palette.classList.add("hidden"));

// ---------- keyboard ----------
addEventListener("keydown", (e) => {
  if (renaming || !isAppShortcut(e)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.ctrlKey && e.key === "Tab") return tabs.cycle(e.shiftKey);
  if (e.ctrlKey && /^Digit[1-9]$/.test(e.code)) return tabs.byIndex(Number(e.code.slice(5)) - 1);
  if (/^Digit[1-9]$/.test(e.code)) return tabs.wsByIndex(Number(e.code.slice(5)) - 1);
  switch (e.key.toLowerCase()) {
    case "t": return void (e.shiftKey ? tabs.reopen() : tabs.open());
    case "w": return tabs.active && void closeTab(tabs.active);
    case "j": return tabs.toggleAI();
    case "p": return openPalette();
    case "b": app.classList.toggle("no-side"); return void setTimeout(() => tabs.active?.fit.fit(), 0);
    case "k": return tabs.active?.term.clear();
    case "[": return e.shiftKey ? tabs.stepWs(-1) : tabs.step(-1);
    case "]": return e.shiftKey ? tabs.stepWs(1) : tabs.step(1);
    case "{": return tabs.stepWs(-1);
    case "}": return tabs.stepWs(1);
  }
}, true);
addEventListener("keyup", (e) => { if (e.key === "Control") tabs.endCycle(); });
addEventListener("blur", () => tabs.endCycle());

tabs.init();
