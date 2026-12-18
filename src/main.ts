import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as pickFolder, ask, message } from "@tauri-apps/plugin-dialog";
import { PROJECT_ICONS, defaultIcon, iconSvg } from "./projecticons";
import { Menu } from "@tauri-apps/api/menu";
import { gist } from "./reply";
import { openExternal, safeHtml } from "./util";
import { plainText } from "./tabs";
import { Tabs, Tab, Workspace, colorLines, pretty, yolo, setYolo, isAppShortcut, quotePath, tilde, basename, newTasks } from "./tabs";
import { FileTree } from "./explorer";
import type { Preview } from "./preview";
import { icon, hydrateIcons } from "./icons";
import * as palette from "./palette";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { settings, update as updateSettings, onSettings, reset as resetSettings, type Settings } from "./settings";
import { createPanels } from "./panels";
import { describe as describeWhen } from "./schedulelib";
import { detectChoices, validChoice, relTo, rankFiles } from "./phonelib";
import { DONATE_URL } from "./links";
import { AGENT, pickSession } from "./sessionpicker";
import { ago } from "./sessionlib";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
hydrateIcons();

const app = $("app");
const tabs = new Tabs($("terminals"));
const tree = new FileTree($("files"));
// The preview (CodeMirror and friends) loads on first use, so launching stays light.
let previewMod: Preview | null = null;
let previewLoading: Promise<Preview> | null = null;
const loadPreview = () => (previewLoading ??= import("./preview").then((m) => {
  previewMod = new m.Preview($("preview-body"), $("preview-name"), $("pv-mode"), ["pv-insert", "pv-reveal", "pv-open"].map((id) => $(id)));
  previewMod.onCreated = (p) => { void tree.reload(true); previewOpen(p); };
  previewMod.onTypePath = (p) => tabs.insert(quotePath(p) + " ");
  previewMod.onDirty = () => { pvSig = ""; renderPvTabs(); };
  previewMod.whoChanged = whoChanged;
  previewMod.rootOf = (p) => (tabs.workspaces.find((w) => p.startsWith(w.root + "/")) ?? tabs.activeWs).root;
  previewMod.formatter = formatOnSave;
  previewMod.onHead = (p) => $("pv-run").classList.toggle("hidden", !runnable(p));
  previewMod.onSendSelection = () => sendSelection();
  previewMod.agentName = () => { const t = agentFor(tabs.activeWs); return t ? AGENT[tabs.effectiveKind(t) as "claude" | "codex"] : ""; };
  previewMod.onRenamed = (from, to) => {
    for (const w of tabs.workspaces) w.open = w.open.map((k) => (k === from ? to : k));
    for (const t of tabs.tabs) if (t.previewPath === from) t.previewPath = to;
    pvUsed.set(to, Date.now());
    tabs.save();
    pvSig = "";
    renderPvTabs();
    void tree.reload(true);
    tree.select(to);
  };
  return previewMod;
}));
const preview = {
  get path() { return previewMod?.path ?? null; },
  get isChanged() { return previewMod?.isChanged ?? false; },
  clear() { previewMod?.clear(); },
  confirmLeave: () => previewMod ? previewMod.confirmLeave() : Promise.resolve(true),
  isDirty: (path: string) => previewMod?.isDirty(path) ?? false,
  dirtyPaths: () => previewMod?.dirtyPaths() ?? [],
  show: (...a: Parameters<Preview["show"]>) => void loadPreview().then((p) => p.show(...a)),
  showUrl: (url: string) => void loadPreview().then((p) => p.showUrl(url)),
  showScratch: (root: string, onSaved: (path: string) => void) => void loadPreview().then((p) => p.showScratch(root, onSaved)),
};

// ---------- panels: overview, git review, prompts, search everywhere ----------
let lastServers: { port: number; command: string; pid: number }[] = [];
function showPanelChrome(key: string) {
  app.classList.remove("no-preview");
  tree.select(null);
  if (tabs.active && tabs.active.previewPath !== key) { tabs.active.previewPath = key; tabs.save(); }
  rememberOpen(key);
  requestAnimationFrame(() => tabs.layout());
}
const panels = createPanels({
  tabs,
  addProject: (root) => tabs.addWorkspace(basename(root), root),
  showCustom: (key, title, tip, build) => { showPanelChrome(key); void loadPreview().then((p) => p.showCustom(key, title, tip, build)); },
  showTextEditor: (key, title, tip, text, onSave) => { showPanelChrome(key); void loadPreview().then((p) => p.showTextEditor(key, title, tip, text, onSave)); },
  open: (target, line) => previewOpen(target, line ?? 0),
  servers: () => lastServers,
  ago: (ms) => ago(ms),
  isDirty: (path) => preview.isDirty(path),
});
const wsByRoot = (root: string) => tabs.workspaces.find((w) => w.root === root) ?? tabs.activeWs;

// Layout: projects (folders) across the top, the current project's terminals down the left.
let renaming = false;
let dragging = false;
let lastProjSig = "";
let lastTermSig = "";

function signal(s: string) { return s ? `<span class="sig ${s}"></span>` : ""; }
const isPermission = (q: string) => /\b(do you want to|would you like to (run|make|create|proceed)|allow|proceed|approve)\b/i.test(q);
/** One line for a tooltip: what a terminal is doing or waiting for. */
function statusLine(t: Tab | undefined): string {
  if (!t) return "";
  const st = tabs.status(t);
  const who = tabs.title(t);
  if (st === "asking") return t.askFrom === "screen" && isPermission(t.asking) ? `${who} needs your OK: ${t.asking}` : `${who} is asking: ${t.asking}`;
  if (st === "busy") return `${who} is working`;
  if (st === "done") return `${who} finished; you have not looked yet`;
  return "";
}
const KIND_ICON = { shell: "terminal", claude: "claude", codex: "codex" } as const;

function render() {
  if (renaming || dragging) return;
  renderProjects();
  renderTerminals();
}

// ---------- left: projects ----------
/** A project's colour: the one chosen for it, or a steady one from its name. Its initial and the window's light use it. */
function projectHue(w: Workspace | string): number {
  if (typeof w !== "string" && w.hue !== null) return w.hue;
  // From the name: one of the chosen lights, so a derived colour is never a muddy one.
  let h = 0;
  for (const c of typeof w === "string" ? w : w.name) h = (h * 31 + c.codePointAt(0)!) >>> 0;
  return LIGHTS[h % LIGHTS.length][1];
}
const LIGHTS: [string, number][] = [["Teal", 170], ["Green", 140], ["Blue", 212], ["Indigo", 238], ["Violet", 265], ["Rose", 335], ["Red", 4], ["Amber", 34]];
/** A project's mark in its tile: a built-in drawing, an image of yours, or its first letter. */
const markImages = new Map<string, string>();
function drawMark(av: HTMLElement, w: Workspace) {
  const letter = (w.name.trim()[0] ?? "?").toLocaleUpperCase("tr");
  const choice = w.icon ?? (defaultIcon(w.name) ? "builtin:" + defaultIcon(w.name) : "letter");
  av.classList.remove("img");
  if (choice.startsWith("builtin:") && Object.prototype.hasOwnProperty.call(PROJECT_ICONS, choice.slice(8))) { av.innerHTML = iconSvg(choice.slice(8), 14); return; }
  if (choice.startsWith("file:")) {
    const path = choice.slice(5);
    const show = (url: string) => { const img = document.createElement("img"); img.src = url; img.alt = ""; av.replaceChildren(img); av.classList.add("img"); };
    const hit = markImages.get(path);
    if (hit) return show(hit);
    av.textContent = letter;
    void invoke<ArrayBuffer>("read_bytes", { path }).then((buf) => {
      const ext = path.split(".").pop()!.toLowerCase();
      const url = URL.createObjectURL(new Blob([buf], { type: ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}` }));
      markImages.set(path, url);
      show(url);
    }).catch(() => {});
    return;
  }
  av.textContent = letter;
}
function setIcon(w: Workspace, icon: string | null) {
  w.icon = icon;
  lastProjSig = "";
  tabs.save();
  render();
}
function iconItems(w: Workspace) {
  return [
    { text: "From the Name", checked: w.icon === null, action: () => setIcon(w, null) },
    { text: "First Letter", checked: w.icon === "letter", action: () => setIcon(w, "letter") },
    null,
    ...Object.entries(PROJECT_ICONS).map(([id, ic]) => ({ text: ic.name, checked: w.icon === "builtin:" + id, action: () => setIcon(w, "builtin:" + id) })),
    null,
    { text: "Choose an Image…", action: async () => {
      const picked = await pickFolder({ multiple: false, directory: false, title: "An image for this project", filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "svg", "webp"] }] });
      if (typeof picked !== "string") return;
      // A copy is kept with Fawn, so the mark stays if the original moves.
      const kept = await invoke<string>("keep_attachment", { path: picked }).catch(() => picked);
      setIcon(w, "file:" + kept);
    } },
  ];
}
function lightItems(w: Workspace) {
  return [
    { text: "From the Name", checked: w.hue === null, action: () => setLight(w, null) },
    null,
    ...LIGHTS.map(([n, h]) => ({ text: n, checked: w.hue === h, action: () => setLight(w, h) })),
  ];
}
function setLight(w: Workspace, hue: number | null) {
  w.hue = hue;
  lastProjSig = "";
  tabs.save();
  render();
  applyLight();
}
/** The window's ambient light follows the project in front. */
function applyLight() {
  const ws = tabs.activeWs;
  if (ws) document.documentElement.style.setProperty("--proj-hue", String(projectHue(ws)));
}

function renderProjects() {
  const sig = tabs.workspaces.map((w) => [w.id, w.name, w.hue, w.icon, w === tabs.activeWs, tabs.wsStatus(w), tabs.wsStatusTab(w)?.asking ?? ""].join(":")).join("|");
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
  const now = current ? "" : statusLine(tabs.wsStatusTab(w));
  el.title = (now ? now + "\n\n" : "") + pretty(w.root) + (i < 9 ? `\n⌘${i + 1}` : "") + "\nDouble-click to rename, right-click for more";
  el.innerHTML = `<span class="pav"></span><span class="tname"></span>${signal(current ? "" : tabs.wsStatus(w))}<button class="x" title="Close project">${icon("close", 12)}</button>`;
  const av = el.querySelector<HTMLElement>(".pav")!;
  drawMark(av, w);
  av.style.setProperty("--hue", String(projectHue(w)));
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
      ...(w.commands.length ? [{ text: "Run", items: w.commands.map((c) => ({ text: c, action: () => tabs.run(c, w) })) }] : []),
      { text: "Save Command…", action: () => { tabs.switchWs(w); saveCommandPrompt(); } },
      { text: "Overview", action: () => { tabs.switchWs(w); panels.overview(w); } },
      { text: "Review Changes", action: () => { tabs.switchWs(w); panels.review(w); } },
      null,
      { text: "Rename…", action: () => inlineEdit(name, (v) => tabs.renameWs(w, v)) },
      { text: "Light Colour", items: lightItems(w) },
      { text: "Icon", items: iconItems(w) },
      { text: "Reveal in Finder", action: () => invoke("reveal_in_finder", { path: w.root }) },
      null,
      { text: "Close Project", action: () => closeProject(w) },
    ]);
  };
  el.onpointerdown = (e) => startDrag(e, el, "y", "#tabstrip .tab", (from, to, after) => {
    tabs.moveWs(tabs.workspaces[from], tabs.workspaces[to], after);
  });
  return el;
}

// ---------- left: this project's terminals ----------
function renderTerminals() {
  const ws = tabs.activeWs;
  if (!ws) return; // the first project is still opening
  const list = tabs.wsTabs(ws);
  const sig = [ws.id, ws.name, ws.root, ...list.map((t) => [t.key, tabs.title(t), tabs.effectiveKind(t), t.cwd, tabs.status(t), t.asking, t === tabs.active, t.queue ? `${t.queue.done}/${t.queue.items.length}/${t.queue.running}` : ""].join(":"))].join("|");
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
  const now = statusLine(t);
  li.title = (now ? now + "\n\n" : "") + pretty(t.cwd) + (i < 9 ? `\n⌃${i + 1}` : "") + "\nDouble-click to rename, right-click for more";
  li.innerHTML = `${icon(KIND_ICON[kind], 14)}<span class="tname"></span>${signal(tabs.status(t))}
    <span class="tkey"></span><button class="x" title="Close terminal (⌘W)">${icon("close", 12)}</button>
    <span class="tpath"><bdi></bdi></span>`;
  const name = li.querySelector<HTMLElement>(".tname")!;
  name.textContent = tabs.title(t);
  // The path only earns its place once the terminal has left the project folder.
  if (t.cwd === t.ws.root) li.querySelector(".tpath")!.remove();
  else li.querySelector("bdi")!.textContent = tilde(t.cwd).replace(tilde(t.ws.root), "").replace(/^\//, "") || tilde(t.cwd);
  li.querySelector(".tkey")!.textContent = t.queue?.items.length ? `${Math.min(t.queue.done, t.queue.items.length)}/${t.queue.items.length}` : i < 9 ? `⌃${i + 1}` : "";
  if (t.queue?.running) li.classList.add("queued");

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
      { text: "Task Queue…", action: () => { tabs.activate(t); panels.queue(t); } },
      { text: "Running Processes…", action: () => panels.procs() },
      { text: "Split with Another Terminal", action: () => { tabs.activate(t); tabs.split(); } },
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

function agentItems(kind: "claude" | "codex", w: Workspace): Item[] {
  return [
    { text: "New Session", action: () => tabs.goAI(kind, true, w, "new") },
    { text: "Continue Last Session", action: () => tabs.goAI(kind, true, w, "continue") },
    { text: "Choose a Session…", action: () => pickSession(kind, w, tabs) },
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
async function showPreview(path: string | null) {
  if (path !== preview.path && !(await preview.confirmLeave())) return;
  app.classList.toggle("no-preview", !path);
  if (path) { rememberOpen(path); if (path.startsWith("/")) rememberFile(path); }
  tree.select(path);
  if (path === preview.path) return;
  if (!path) preview.clear();
  else if (path.startsWith("overview:")) panels.overview(wsByRoot(path.slice(9)));
  else if (path.startsWith("git:")) panels.review(wsByRoot(path.slice(4)));
  else if (path === "prompts:") void panels.editPrompts();
  else if (path.startsWith("queue:")) panels.queue(tabs.tabs.find((t) => `queue:${t.key}` === path) ?? tabs.active);
  else if (path === "new-project:") panels.newProject();
  else if (path === "procs:") panels.procs();
  else if (path.startsWith("data:")) panels.data(wsByRoot(path.slice(5)));
  else if (path.startsWith("replace:")) panels.replaceInFiles(wsByRoot(path.slice(8)));
  else if (path.startsWith("history:")) void (await loadPreview()).showHistory(path.slice(8), (p) => previewOpen(p));
  else if (/^https?:\/\//.test(path)) preview.showUrl(path);
  else if (path === "scratch:") preview.showScratch(tabs.activeWs.root, (saved) => {
    tabs.activeWs.open = tabs.activeWs.open.filter((k) => k !== "scratch:");
    previewOpen(saved);
  })
  else preview.show(path, tree.git.has(path));
  requestAnimationFrame(() => tabs.active?.fit.fit());
}
/** Open something in the preview panel and remember it for this terminal. */
function previewOpen(target: string, line = 0) {
  if (tabs.active) tabs.active.previewPath = target;
  if (line && !/^(https?:|scratch:|overview:|git:|prompts:|queue:|new-project:|data:|procs:|replace:|history:)/.test(target)) {
    app.classList.remove("no-preview");
    rememberOpen(target);
    tree.select(target);
    preview.show(target, tree.git.has(target), false, line);
    requestAnimationFrame(() => tabs.active?.fit.fit());
  } else showPreview(target);
  tabs.save();
}
/** Who most likely just changed a file: the agent in that project that talked last (within 2 minutes). */
function whoChanged(path: string): string {
  const now = performance.now();
  const near = tabs.tabs
    .filter((t) => tabs.effectiveKind(t) !== "shell" && path.startsWith(t.ws.root + "/") && now - t.lastOutput < 120_000)
    .sort((a, b) => b.lastOutput - a.lastOutput)[0];
  return near ? AGENT[tabs.effectiveKind(near) as "claude" | "codex"] : "";
}
/** The agent a selection goes to: the current terminal when it runs one, else the project's last used. */
function agentFor(ws: Workspace): Tab | undefined {
  const isAgent = (t: Tab) => tabs.effectiveKind(t) !== "shell";
  return tabs.active && tabs.active.ws === ws && isAgent(tabs.active) ? tabs.active : ws.mru.find(isAgent);
}
/**
 * ⌘L in the editor: type "src/x.py:12-20" and the selected code into the project's agent, without
 * pressing Enter, so you add your question and send it yourself.
 */
function sendSelection() {
  const sel = previewMod?.selection();
  if (!sel) return;
  const ws = tabs.activeWs;
  const t = agentFor(ws);
  if (!t) {
    void message("Start Claude or Codex in this project first (⌘J), then press ⌘L again.", { title: "No agent to send the selection to" });
    return;
  }
  const base = sel.path.startsWith(t.cwd + "/") ? t.cwd : ws.root;
  const rel = sel.path.startsWith(base + "/") ? sel.path.slice(base.length + 1) : sel.path;
  const ref = `${rel}:${sel.from}${sel.to > sel.from ? `-${sel.to}` : ""}`;
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(sel.path)?.[1] ?? "";
  const text = sel.text ? `${ref}\n\`\`\`${ext}\n${sel.text.replace(/\n$/, "")}\n\`\`\`\n` : `${ref} `;
  // A paste, so new lines never send it; control characters are dropped so the paste cannot end early.
  invoke("pty_write", { id: t.ptyId, data: "\x1b[200~" + plainText(text) + "\x1b[201~" });
  tabs.activate(t);
}
const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);
tabs.onLink = (url, external) => (isLocal(url) && !external ? previewOpen(url) : openUrl(url));
tabs.onFileLink = (path, line) => previewOpen(path, line);
const scratchFile = () => previewOpen("scratch:");

// ---------- preview tabs: everything opened in the preview stays one click away ----------
const pvTabs = document.getElementById("pv-tabs")!;
function pvLabel(k: string): string {
  if (k === "scratch:") return "Untitled";
  if (k.startsWith("queue:")) return "Task queue";
  if (k === "procs:") return "Processes";
  if (k.startsWith("overview:")) return "Overview";
  if (k.startsWith("git:")) return "Changes";
  if (k.startsWith("data:")) return "Data";
  if (k.startsWith("replace:")) return "Replace";
  if (k.startsWith("history:")) return `History: ${basename(k.slice(8))}`;
  if (k === "prompts:") return "Prompts";
  if (k === "new-project:") return "New project";
  if (/^https?:/.test(k)) { try { return new URL(k).host; } catch { return k; } }
  return k.split("/").pop() || k;
}
/** When each preview tab was last looked at, so a full strip lets go of the one unused longest. */
const pvUsed = new Map<string, number>();
const PV_MAX = 12;
function rememberOpen(key: string) {
  const ws = tabs.activeWs;
  if (!ws) return;
  pvUsed.set(key, Date.now());
  if (!ws.open.includes(key)) {
    ws.open.push(key);
    if (ws.open.length > PV_MAX) {
      // Never a tab with unsaved edits, never the one just opened.
      const spare = ws.open.filter((k) => k !== key && !preview.isDirty(k));
      const oldest = spare.sort((a, b) => (pvUsed.get(a) ?? 0) - (pvUsed.get(b) ?? 0))[0];
      if (oldest) ws.open.splice(ws.open.indexOf(oldest), 1);
    }
    tabs.save();
  }
  renderPvTabs();
}
/** Ask what to do with unsaved edits. "save", "discard" or "cancel". */
async function unsavedChoice(text: string, title: string, save = "Save", discard = "Don't Save"): Promise<"save" | "discard" | "cancel"> {
  const r = await message(text, { title, kind: "warning", buttons: { yes: save, no: discard, cancel: "Cancel" } });
  return r === save || r === "Yes" ? "save" : r === discard || r === "No" ? "discard" : "cancel";
}
async function closePvTab(key: string) {
  const ws = tabs.activeWs;
  if (!ws.open.includes(key)) return;
  if (preview.isDirty(key)) {
    const name = key.split("/").pop();
    const c = await unsavedChoice(`${name} has changes you have not saved.`, `Save ${name}?`);
    if (c === "cancel") return;
    const p = await loadPreview();
    if (c === "save" && !(await p.saveFile(key))) {
      if (!(await ask(`${name} also changed on disk after you started editing. Saving replaces those changes with yours.`,
        { title: "Save over the newer version?", kind: "warning", okLabel: "Save Anyway", cancelLabel: "Cancel" }))) return;
      await p.saveFile(key, true);
    }
    if (c === "discard") p.discard(key);
  }
  const i = ws.open.indexOf(key);
  if (i < 0) return;
  ws.open.splice(i, 1);
  pvUsed.delete(key);
  if (preview.path === key || tabs.active?.previewPath === key) {
    // Back to the tab used before this one, like a browser.
    const next = [...ws.open].sort((a, b) => (pvUsed.get(b) ?? 0) - (pvUsed.get(a) ?? 0))[0] ?? ws.open[Math.min(i, ws.open.length - 1)];
    if (next) previewOpen(next); else closePreview();
  }
  tabs.save();
  renderPvTabs();
}
async function closeOtherPvTabs(keep: string) {
  for (const k of [...tabs.activeWs.open]) if (k !== keep) await closePvTab(k);
}
/** ⌥⌘← / ⌥⌘→: the previous or next preview tab. */
function stepPvTab(dir: number) {
  const open = tabs.activeWs.open;
  if (!open.length) return;
  const i = open.indexOf(tabs.active?.previewPath ?? "");
  previewOpen(open[(i + dir + open.length) % open.length]);
}
function pvTabMenu(k: string) {
  const file = k.startsWith("/");
  const ws = tabs.activeWs;
  const rel = file && k.startsWith(ws.root + "/") ? k.slice(ws.root.length + 1) : k;
  void popup([
    { text: "Close", action: () => void closePvTab(k) },
    { text: "Close Others", enabled: ws.open.length > 1, action: () => void closeOtherPvTabs(k) },
    ...(preview.isDirty(k) ? [null, { text: "Save", action: () => void loadPreview().then((p) => p.saveFile(k)) }, { text: "Discard Changes", action: () => void loadPreview().then((p) => p.discard(k)) }] : []),
    ...(file ? [
      null,
      { text: "Copy Path", action: () => navigator.clipboard.writeText(k) },
      { text: "Copy Relative Path", action: () => navigator.clipboard.writeText(rel) },
      { text: "Type Path in Terminal", action: () => tabs.insert(quotePath(k) + " ") },
      { text: "Reveal in Finder", action: () => invoke("reveal_in_finder", { path: k }) },
      null,
      { text: "Show File History", action: () => previewOpen("history:" + k) },
    ] : []),
  ]);
}
let pvSig = "";
function renderPvTabs() {
  const ws = tabs.activeWs;
  const current = tabs.active?.previewPath ?? null;
  const dirty = (ws?.open ?? []).filter((k) => preview.isDirty(k));
  const sig = JSON.stringify([ws?.id, current, ws?.open, dirty]);
  if (sig === pvSig) return;
  pvSig = sig;
  pvTabs.replaceChildren(...(ws?.open ?? []).map((k) => {
    const b = document.createElement("div");
    const edited = dirty.includes(k);
    b.className = "pvtab" + (k === current ? " on" : "") + (edited ? " edited" : "");
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(k === current));
    b.title = (/^\//.test(k) ? k : pvLabel(k)) + (edited ? "\nNot saved yet" : "");
    const name = document.createElement("span");
    name.textContent = pvLabel(k);
    const x = document.createElement("button");
    x.className = "x";
    x.title = edited ? "Close (asks about the unsaved changes)" : "Close";
    x.setAttribute("aria-label", x.title);
    x.innerHTML = icon("close", 10);
    x.onclick = (e) => { e.stopPropagation(); void closePvTab(k); };
    b.append(name, x);
    b.onclick = () => { if (!suppressClick && k !== current) previewOpen(k); };
    b.onauxclick = (e) => { if (e.button === 1) void closePvTab(k); };
    b.oncontextmenu = (e) => { e.preventDefault(); pvTabMenu(k); };
    b.onpointerdown = (e) => startDrag(e, b, "x", "#pv-tabs .pvtab", (from, to, after) => {
      const open = tabs.activeWs.open;
      const [moved] = open.splice(from, 1);
      let at = to > from ? to - 1 : to;
      if (after) at++;
      open.splice(at, 0, moved);
      tabs.save();
      pvSig = "";
      renderPvTabs();
    });
    return b;
  }));
  pvTabs.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// Files a terminal program `open`ed (see inbox.rs): show the last, keep the rest as tabs.
setInterval(async () => {
  if (!settings.catchOpen) return;
  const files = await invoke<string[]>("open_inbox_take").catch(() => [] as string[]);
  if (!files.length) return;
  files.slice(0, -1).forEach(rememberOpen);
  previewOpen(files[files.length - 1]);
}, 1000);

// ---------- keep the Mac awake (screen may sleep) while agents work ----------
const awakeBtn = $("btn-awake");
let awakeUntil = 0;
function drawAwake() {
  const left = awakeUntil - Date.now() / 1000;
  const on = left > 0;
  const h = Math.floor(left / 3600), m = Math.ceil((left % 3600) / 60);
  awakeBtn.classList.toggle("on", on);
  // Only the icon while off; the time left while on.
  awakeBtn.querySelector("span")!.textContent = !on ? "" : `${h ? `${h}h ` : ""}${m === 60 ? "" : `${m}m`}`.trim();
  awakeBtn.title = on ? "The Mac stays awake until then. Click to change." : "Keep the Mac awake for a while so agents keep working; the screen can still turn off and lock";
}
async function keepAwake(minutes: number) {
  try {
    awakeUntil = minutes ? await invoke<number>("awake_start", { minutes }) : (await invoke("awake_stop"), 0);
  } catch (e) { message(String(e), { title: "Could not keep the Mac awake", kind: "error" }); awakeUntil = 0; }
  updateSettings({ awakeUntil });
  drawAwake();
}
const AWAKE_CHOICES: [string, number][] = [["1 Hour", 60], ["2 Hours", 120], ["4 Hours", 240], ["8 Hours", 480], ["12 Hours", 720]];
function awakeMenu() {
  const on = awakeUntil > Date.now() / 1000;
  void popup([
    { text: on ? "Keep Awake For (from now)" : "Keep the Mac Awake For", enabled: false },
    ...AWAKE_CHOICES.map(([text, min]) => ({ text, action: () => void keepAwake(min) })),
    ...(on ? [null, { text: "Let the Mac Sleep Again", action: () => void keepAwake(0) }] : []),
  ]);
}
awakeBtn.onclick = awakeMenu;
// After a restart, carry on with whatever time is left.
if (settings.awakeUntil > Date.now() / 1000 + 60) void keepAwake(Math.min(24 * 60, Math.round((settings.awakeUntil - Date.now() / 1000) / 60)));
setInterval(async () => {
  if (awakeUntil) awakeUntil = await invoke<number>("awake_status").catch(() => 0);
  drawAwake();
}, 30000);

function closePreview() {
  toggleWide(false);
  if (tabs.active) tabs.active.previewPath = null;
  showPreview(null);
  tabs.save();
  tabs.active?.term.focus();
}

let treeRoot = "";
// Chat | Terminal, for Claude tabs.
const viewSeg = $("view-seg");
viewSeg.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-view]");
  if (b && tabs.active) void tabs.setView(tabs.active, b.dataset.view as "chat" | "terminal", true);
});
// The model of the chat in front, at the foot of the sidebar; click to switch.
function renderModel() {
  const name = tabs.active?.chat?.modelName ?? "";
  const b = $("side-model");
  b.classList.toggle("hidden", !name);
  b.querySelector(".m-name")!.textContent = name;
}
window.addEventListener("fawn:chat-model", renderModel);
$("side-model").onclick = (e) => { e.stopPropagation(); tabs.active?.chat?.modelMenu($("side-model")); };
function renderViewSeg() {
  const t = tabs.active;
  const agentTab = !!t && (t.launched === "claude" || t.kind === "claude" || t.launched === "codex" || t.kind === "codex");
  viewSeg.classList.toggle("hidden", !agentTab);
  for (const b of viewSeg.querySelectorAll<HTMLElement>("button")) b.classList.toggle("on", b.dataset.view === (t?.view ?? "terminal"));
  renderModel();
}

// Claude's plan usage at the foot of the sidebar (saved by Claude's own status line, see usage.rs).
interface Window5 { used_percentage: number; resets_at?: number }
async function refreshUsage() {
  const u = await invoke<{ five_hour: Window5 | null; seven_day: Window5 | null; at: number } | null>("claude_usage").catch(() => null);
  const box = $("usage");
  const w = u?.seven_day ?? u?.five_hour;
  if (!u || !w) { box.classList.add("hidden"); return; }
  const pct = Math.max(0, Math.min(100, Math.round(w.used_percentage)));
  box.classList.remove("hidden");
  box.querySelector(".u-label")!.textContent = u.seven_day ? "This week" : "Next 5 hours";
  box.querySelector(".u-pct")!.textContent = `${pct}%`;
  (box.querySelector(".u-bar i") as HTMLElement).style.width = `${pct}%`;
  box.classList.toggle("high", pct >= 80);
  const when = (t?: number) => t ? new Date(t * 1000).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "";
  box.querySelector(".u-reset")!.textContent = w.resets_at ? `Resets ${when(w.resets_at)}` : "";
  const five = u.five_hour ? `\nNext 5 hours: ${Math.round(u.five_hour.used_percentage)}%${u.five_hour.resets_at ? `, resets ${when(u.five_hour.resets_at)}` : ""}` : "";
  const age = Math.round((Date.now() / 1000 - u.at) / 60);
  box.title = `Claude plan usage, as Claude last reported it${age > 1 ? ` (${age} min ago)` : ""}.${five}`;
}
void refreshUsage();
setInterval(() => { if (!document.hidden) void refreshUsage(); }, 60000);
addEventListener("focus", () => void refreshUsage());

// The window's edge: amber while an agent waits for you, a short green when one finishes.
let doneFlash = 0;
function edgeGlow() {
  const asking = tabs.tabs.some((t) => !!t.asking);
  document.body.classList.toggle("edge-asking", asking);
}
function flashDone() {
  document.body.classList.remove("edge-done");
  void document.body.offsetWidth;
  document.body.classList.add("edge-done");
  clearTimeout(doneFlash);
  doneFlash = window.setTimeout(() => document.body.classList.remove("edge-done"), 2600);
  // A turn just ended, so Claude has new usage numbers.
  window.setTimeout(() => void refreshUsage(), 1500);
}
// Another project: its light, and a short fade of the middle.
tabs.onWsSwitch = () => {
  const m = $("terminals");
  m.classList.remove("ws-fade"); void m.offsetWidth; m.classList.add("ws-fade");
  requestAnimationFrame(applyLight);
};
// Focus mode (⌘.): only the conversation, centred.
function toggleFocus() {
  app.classList.toggle("focus-mode");
  setTimeout(() => tabs.active?.fit.fit(), 220);
}

tabs.onChange = () => {
  render();
  applyLight();
  edgeGlow();
  renderViewSeg();
  renderPvTabs();
  panels.refresh();
  const ws = tabs.activeWs;
  if (ws && ws.root !== treeRoot) {
    treeRoot = ws.root;
    tree.setRoot(ws.root, ws.expanded, tabs.active?.previewPath ?? null);
    refreshGit();
  }
};

// ---------- git: mark changed files, refresh with the tree ----------
let gitBranch: string | null = null;
let repoWeb: string | null = null;
const openUrl = (url: string) => invoke("open_url", { url });
/** The project's repository pages, offered in ⌘K when the folder has a GitHub or GitLab remote. */
function repoCommands(): Cmd[] {
  if (!repoWeb) return [];
  const web = repoWeb;
  const gh = new URL(web).hostname.endsWith("github.com");
  const site = gh ? "GitHub" : new URL(web).hostname.includes("gitlab") ? "GitLab" : "Repository";
  return [
    { label: `${site}: Open Repository`, run: () => openUrl(web) },
    ...(gitBranch ? [{ label: `${site}: Open Branch “${gitBranch}”`, run: () => openUrl(`${web}/tree/${encodeURIComponent(gitBranch!)}`) }] : []),
    { label: `${site}: ${gh ? "Pull Requests" : "Merge Requests"}`, run: () => openUrl(gh ? `${web}/pulls` : `${web}/-/merge_requests`) },
    { label: `${site}: Issues`, run: () => openUrl(gh ? `${web}/issues` : `${web}/-/issues`) },
    ...(gh ? [
      { label: "GitHub: Actions", run: () => openUrl(`${web}/actions`) },
      ...(gitBranch ? [{ label: "GitHub: Compare Branch / Open Pull Request", run: () => openUrl(`${web}/compare/${encodeURIComponent(gitBranch!)}?expand=1`) }] : []),
    ] : []),
    { label: `${site}: Copy Link`, run: () => navigator.clipboard.writeText(web) },
  ];
}
async function refreshGit() {
  const root = treeRoot;
  if (!root || document.hidden) return;
  const st = await invoke<{ root: string | null; branch: string | null; web: string | null; files: Record<string, string> }>("git_status", { path: root });
  if (root !== treeRoot) return;
  tree.setGit(st.files);
  const n = Object.keys(st.files).length;
  const row = $("git-row");
  row.classList.toggle("hidden", !settings.gitPanel || !st.root || !n);
  row.querySelector("span")!.textContent = `${n} change${n === 1 ? "" : "s"}${st.branch ? ` on ${st.branch}` : ""}`;
  if (st.branch !== gitBranch) { gitBranch = st.branch; $("proj-branch").textContent = st.branch ?? ""; }
  repoWeb = st.web;
  // Keep the preview's Changes segment in sync with what git sees.
  if (preview.path && tree.git.has(preview.path) !== preview.isChanged) preview.show(preview.path, tree.git.has(preview.path), true);
}
setInterval(refreshGit, 3000);

// ---------- saved commands (shown in the chat's message box) ----------
window.addEventListener("fawn:save-command", () => saveCommandPrompt());
window.addEventListener("fawn:command-menu", (e) => {
  const cmd = (e as CustomEvent<string>).detail;
  popup([
    { text: "Send to Current Terminal", action: () => tabs.send(cmd) },
    { text: "Run in New Terminal", action: () => tabs.run(cmd) },
    null,
    { text: "Remove Command", action: () => tabs.removeCommand(cmd) },
  ]);
});
function saveCommandPrompt() {
  const ws = tabs.activeWs;
  palette.openPrompt({
    placeholder: "Quick command, e.g. /park or npm test",
    hint: `Saved in ${ws.name}. Click sends it to the current terminal and presses Enter; ⌥-click runs it in a new terminal.`,
    multiline: false,
    onSubmit: (v) => tabs.saveCommand(v, ws),
    onClose: () => tabs.active?.term.focus(),
  });
}
// The overview opens only when asked (project name, ⌘K), never by itself on a switch.
tabs.onSwitch = (t) => { void showPreview(t.previewPath); };

// ---------- controls ----------
$("btn-newtab").onclick = () => popup([
  { text: "Add Existing Folder…", action: () => void addProject() },
  { text: "New Project…", action: () => panels.newProject() },
]);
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
$("btn-newfile").onclick = scratchFile;
// Files folds away; remembered.
const filesFolded = () => localStorage.getItem("fawn.filesFolded") === "1";
const applyFilesFold = () => document.getElementById("sidebar")!.classList.toggle("files-folded", filesFolded());
applyFilesFold();
$("files-toggle").onclick = () => { localStorage.setItem("fawn.filesFolded", filesFolded() ? "0" : "1"); applyFilesFold(); };
$("git-row").onclick = () => panels.review();
$("proj-name").onclick = () => panels.overview();
$("proj-path").onclick = () => invoke("reveal_in_finder", { path: tabs.activeWs.root });
$("btn-hidden").onclick = async () => {
  await tree.setHidden(!tree.hidden);
  $("btn-hidden").classList.toggle("on", tree.hidden);
  $("btn-hidden").title = tree.hidden ? "Hide hidden files" : "Show hidden files";
};
const syncCollapse = () => {
  const b = $("btn-collapse");
  b.title = tree.anyOpen ? "Collapse all folders" : "Expand top-level folders";
  b.classList.toggle("on", tree.anyOpen);
};
$("btn-collapse").onclick = () => void tree.toggleAll();
tree.onExpandChange = () => { tabs.save(); syncCollapse(); };
tree.onFile = (p) => previewOpen(p);
tabs.onFileMenu = (p, addToMessage) => popup([
  { text: "Preview", action: () => previewOpen(p) },
  { text: "Open in Default App", action: () => void openExternal(p) },
  { text: "Reveal in Finder", action: () => invoke("reveal_in_finder", { path: p }) },
  null,
  { text: "Copy Path", action: () => navigator.clipboard.writeText(p) },
  { text: "Add to Message", action: addToMessage },
]);
tree.onInsert = (p) => tabs.insert(quotePath(p) + " ");
tree.onContext = async (_e, p, dir) => {
  const conv = dir ? [] : await import("./convert").then((m) => m.targets(p)).catch(() => []);
  const convItems = conv.map(({ to, label }) => ({ text: label, action: () => convertFile(p, to) }));
  popup([
  ...(dir ? [] : [{ text: "Preview", action: () => tree.onFile(p) }, { text: "Open in Default App", action: () => void openExternal(p) }]),
  { text: "Reveal in Finder", action: () => invoke("reveal_in_finder", { path: p }) },
  null,
  { text: "Type Path in Terminal", action: () => tabs.insert(quotePath(p) + " ") },
  { text: "Copy Path", action: () => navigator.clipboard.writeText(p) },
  ...(convItems.length ? [null, { text: "Convert To", items: convItems }] : []),
  ...(settings.dataPanel && !dir && /\.(csv|tsv|xlsx|xlsm|sqlite3?|db)$/i.test(p) ? [{ text: "Query with SQL", action: () => panels.data(tabs.activeWs, p) }] : []),
  ...(dir ? [null, { text: "New Spreadsheet", action: () => newFile(p, "xlsx") }, { text: "New Document", action: () => newFile(p, "docx") }, { text: "New Note (Markdown)", action: () => newFile(p, "md") },
    null, { text: "New Terminal Here", action: () => tabs.open(p) }, { text: "Add as Project", action: () => tabs.addWorkspace(basename(p), p) }] : []),
  ]);
};
/** Create an empty spreadsheet, Word document or Markdown file and open it. */
async function newFile(dir: string, kind: "xlsx" | "docx" | "md") {
  try {
    const name = { xlsx: "Untitled", docx: "Untitled", md: "Untitled" }[kind];
    const target = await invoke<string>("unique_path", { path: `${dir}/${name}.${kind}`, ext: kind });
    let data: Uint8Array;
    if (kind === "xlsx") {
      const ExcelJS = (await import("exceljs")).default;
      const wb = new ExcelJS.Workbook();
      wb.addWorksheet("Sheet1");
      data = new Uint8Array(await wb.xlsx.writeBuffer());
    } else if (kind === "docx") {
      const d = await import("docx");
      data = new Uint8Array(await (await d.Packer.toBlob(new d.Document({ sections: [{ children: [new d.Paragraph("")] }] }))).arrayBuffer());
    } else data = new TextEncoder().encode("# Notes\n\n");
    const { writeBytes } = await import("./office");
    await writeBytes(target, data);
    await tree.reload(true);
    previewOpen(target);
  } catch (err) {
    message(`The file could not be created: ${err}`, { title: "Could not create file", kind: "error" });
  }
}

async function convertFile(p: string, to: string) {
  try {
    const { convert } = await import("./convert");
    const out = await convert(p, to);
    await tree.reload(true);
    previewOpen(out);
  } catch (err) {
    message(`${basename(p)} could not be converted: ${err}`, { title: "Conversion failed", kind: "error" });
  }
}

$("pv-run").onclick = () => void runPreviewFile();
$("pv-insert").onclick = () => preview.path && tabs.insert(quotePath(preview.path) + " ");
$("pv-reveal").onclick = () => preview.path && invoke("reveal_in_finder", { path: preview.path });
// ••• : everything the preview bar used to show as icons, plus the view (Rendered, Source, Changes).
$("pv-more").onclick = () => {
  const shown = (id: string) => !$(id).classList.contains("hidden");
  const modes = [...$("pv-mode").querySelectorAll<HTMLButtonElement>("button[data-mode]")];
  popup([
    ...(!$("pv-mode").classList.contains("hidden") ? [...modes.map((b) => ({ text: b.textContent === "Spreadsheet" ? "Edit as Spreadsheet" : `View: ${b.textContent}`, checked: b.classList.contains("on"), action: () => b.click() })), null] : []),
    ...(shown("pv-run") ? [{ text: "Run This File (⌘R)", action: () => $("pv-run").click() }] : []),
    ...(shown("pv-insert") ? [{ text: "Type Path in Terminal", action: () => $("pv-insert").click() }] : []),
    ...(shown("pv-reveal") ? [{ text: "Reveal in Finder", action: () => $("pv-reveal").click() }] : []),
    { text: "Use the Whole Window (⌘⇧M)", action: () => $("pv-wide").click() },
    null,
    { text: "Close Preview (Esc)", action: () => $("pv-close").click() },
  ]);
};
$("pv-open").onclick = () => { if (preview.path) void openExternal(preview.path); };
$("pv-close").onclick = closePreview;
function toggleWide(force?: boolean) {
  app.classList.toggle("wide-preview", force);
  $("pv-wide").classList.toggle("on", app.classList.contains("wide-preview"));
  requestAnimationFrame(() => tabs.layout());
}
$("pv-wide").onclick = () => toggleWide();
// Esc closes the preview, but never while typing in a terminal (vim, Claude... need Esc).
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || app.classList.contains("no-preview")) return;
  if ((e.target as HTMLElement).closest(".term, [contenteditable='true'], #palette")) return;
  closePreview();
});

// Finder → terminal drop types the quoted paths, like Terminal.app.
// Dropped on a task or to-do field, the files go into that field instead.
// A chat under the pointer lights up while files are dragged over it.
let dropChat: Element | null = null;
const markDrop = (c: Element | null) => { if (c !== dropChat) { dropChat?.classList.remove("drop-on"); c?.classList.add("drop-on"); dropChat = c; } };
getCurrentWebview().onDragDropEvent((e) => {
  if (e.payload.type === "enter" || e.payload.type === "over") {
    const { x, y } = e.payload.position;
    return markDrop(document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio)?.closest(".chat") ?? null);
  }
  markDrop(null);
  if (e.payload.type !== "drop" || !e.payload.paths.length) return;
  const { x, y } = e.payload.position;
  const at = document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio);
  const field = at?.closest?.(".qcompose, .tcompose, .chat")?.querySelector<HTMLElement>("[data-drop-target]");
  if (field) return void field.dispatchEvent(new CustomEvent("fawn:drop", { detail: e.payload.paths }));
  tabs.insert(e.payload.paths.map(quotePath).join(" ") + " ");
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

// ---------- quick actions ----------
function goToTerminal() {
  palette.openList({
    placeholder: "Go to terminal or project",
    empty: "No terminal matches.",
    onClose: () => tabs.active?.term.focus(),
    items: (q) => tabs.tabs
      .map((t) => ({ t, score: palette.fuzzy(q, `${t.ws.name} ${tabs.title(t)}`, 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => (q ? b.score - a.score : 0))
      .map(({ t }) => ({ label: `${tabs.title(t)} in ${t.ws.name}`, detail: pretty(t.cwd), run: () => tabs.activate(t) })),
  });
}

let fileCache: { root: string; at: number; files: string[] } | null = null;
function findFile() {
  const root = tabs.activeWs.root;
  palette.openList({
    placeholder: `Find a file in ${tabs.activeWs.name}`,
    empty: "No file matches.",
    onClose: () => { if (app.classList.contains("no-preview")) tabs.active?.term.focus(); },
    items: async (q) => {
      if (!fileCache || fileCache.root !== root || Date.now() - fileCache.at > 15000) {
        fileCache = { root, at: Date.now(), files: await invoke<string[]>("list_files", { root }) };
      }
      const cut = root.length + 1;
      if (!q) {
        // Nothing typed yet: what you opened lately in this project, then the rest.
        const recent = recentFiles().filter((p) => p.startsWith(root + "/")).slice(0, 15);
        const rest = fileCache.files.filter((p) => !recent.includes(p)).slice(0, 80);
        return [...recent, ...rest].map((p) => { const rel = p.slice(cut); return { label: rel.slice(rel.lastIndexOf("/") + 1), detail: [dirOfRel(rel), recent.includes(p) ? "recent" : ""].filter(Boolean).join(" · "), run: () => tree.onFile(p) }; });
      }
      return fileCache.files
        .map((p) => { const rel = p.slice(cut); return { p, rel, score: palette.fuzzy(q, rel, rel.lastIndexOf("/") + 1) }; })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.rel.length - b.rel.length)
        .slice(0, 80)
        .map(({ p, rel }) => ({ label: rel.slice(rel.lastIndexOf("/") + 1), detail: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "", run: () => tree.onFile(p) }));
    },
  });
}

function askBothPrompt() {
  palette.openPrompt({
    placeholder: `Ask Claude and Codex in ${tabs.activeWs.name}`,
    hint: "Enter sends to both, side by side. ⇧Enter adds a line.",
    multiline: true,
    onSubmit: (v) => tabs.askBoth(v),
    onClose: () => tabs.active?.term.focus(),
  });
}

// ---------- keyboard ----------
/** The last click was in the preview, so ⌘W means its tab even when nothing there has focus. */
let inPanel = false;
addEventListener("pointerdown", (e) => { inPanel = !!(e.target as HTMLElement).closest?.("#panel"); }, true);
addEventListener("focusin", (e) => { if ((e.target as HTMLElement).closest?.(".term")) inPanel = false; });
addEventListener("keydown", (e) => {
  if (renaming || palette.isOpen() || !isAppShortcut(e)) return;
  // Inside an editor (spreadsheet, document, code, notes) its own ⌘B/⌘F/⌘C… win; only navigation stays global.
  if ((e.target as HTMLElement).closest?.(".grid-root, .doc-edit, .cm-editor, .office")
      && !(/^Digit[1-9]$/.test(e.code) || ["t", "w", "j", "p", "o", ",", "m", "n", "arrowleft", "arrowright"].includes(e.key.toLowerCase()) || (e.ctrlKey && e.key === "Tab"))) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.ctrlKey && e.key === "Tab") return tabs.cycle(e.shiftKey);
  if (e.altKey && e.key === "ArrowLeft") return stepPvTab(-1);
  if (e.altKey && e.key === "ArrowRight") return stepPvTab(1);
  if (e.key === "Enter") return askBothPrompt();
  if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
    const cmd = tabs.activeWs.commands[Number(e.code.slice(5)) - 1];
    return void (cmd && tabs.send(cmd));
  }
  if (e.ctrlKey && /^Digit[1-9]$/.test(e.code)) return tabs.byIndex(Number(e.code.slice(5)) - 1);
  if (/^Digit[1-9]$/.test(e.code)) return tabs.wsByIndex(Number(e.code.slice(5)) - 1);
  if (["=", "+"].includes(e.key)) return zoom(1);
  if (e.key === "-") return zoom(-1);
  if (e.key === "0") return updateSettings({ fontSize: 13, previewFontSize: 12 });
  if (e.key === ",") return openSettings();
  if (e.key === ";") return void panels.prompts();
  switch (e.key.toLowerCase()) {
    case "f": return e.shiftKey ? panels.searchEverywhere() : openSearch();
    case "g": return panels.review();
    case "l": return panels.queue();
    case "h": if (e.shiftKey) return panels.replaceInFiles(); break;
    case "c": return tabs.copy(tabs.active, true);
    case "n": return e.shiftKey ? undefined : scratchFile();
    case "m": return toggleWide();
    case "t": return void (e.shiftKey ? tabs.reopen() : tabs.open());
    case "w":
      // In the preview, ⌘W closes the preview tab, not the terminal.
      if ((inPanel || (e.target as HTMLElement).closest?.("#panel")) && tabs.active?.previewPath && !app.classList.contains("no-preview")) return void closePvTab(tabs.active.previewPath);
      return tabs.active && void closeTab(tabs.active);
    case "j": return tabs.toggleAI();
    case "p": return goToTerminal();
    case "o": return e.shiftKey ? void goToSymbol() : findFile();
    case "r": return void runPreviewFile();
    case "d": return void (e.shiftKey ? tabs.unsplit() : tabs.split());
    case "b": app.classList.toggle("no-side"); return void setTimeout(() => tabs.active?.fit.fit(), 0);
    case ".": return toggleFocus();
    // ⌘K with text selected in the editor: Edit with Claude. Otherwise the command palette.
    case "k": return e.shiftKey ? tabs.active?.term.clear() : previewMod?.canInlineEdit() ? void previewMod.inlineEdit() : commandPalette();
    case "[": return e.shiftKey ? tabs.stepWs(-1) : tabs.step(-1);
    case "]": return e.shiftKey ? tabs.stepWs(1) : tabs.step(1);
    case "{": return tabs.stepWs(-1);
    case "}": return tabs.stepWs(1);
  }
}, true);
addEventListener("keyup", (e) => { if (e.key === "Control") tabs.endCycle(); });
addEventListener("blur", () => tabs.endCycle());


// ---------- format on save ----------
/**
 * The project's formatter, if it configures one. It is the project's own program (from its
 * .venv or node_modules), so Fawn asks once before running it.
 */
async function formatOnSave(path: string): Promise<string | null> {
  if (!settings.formatOnSave) return null;
  const root = (tabs.workspaces.find((w) => path.startsWith(w.root + "/")) ?? tabs.activeWs).root;
  const which = await invoke<[string, string] | null>("format_which", { root, path }).catch(() => null);
  if (!which) return null;
  const [name, bin] = which;
  let ok = settings.formatTrust[bin];
  if (ok === undefined) {
    ok = await ask(`This project formats its files with ${name}:\n\n${tilde(bin)}\n\nFormat files with it when you save them in Fawn? It runs that program on the file you saved.`, { title: `Format with ${name} on save?`, okLabel: "Format on Save", cancelLabel: "Don’t Format" });
    updateSettings({ formatTrust: { ...settings.formatTrust, [bin]: ok } });
  }
  if (!ok) return null;
  try { return await invoke<string | null>("format_file", { root, path }); }
  catch (e) { toast(`Saved, but not formatted. ${e}`, "error"); return null; }
}

// ---------- go to a symbol in the file (⌘⇧O) ----------
async function goToSymbol() {
  const syms = await previewMod?.fileSymbols();
  if (!syms) return toast("Open a file in the preview first.");
  if (!syms.length) return toast("No functions, classes or headings found in this file.");
  palette.openList({
    placeholder: `Go to a symbol in ${basename(preview.path ?? "")}`,
    empty: "No symbol matches.",
    onClose: () => {},
    items: (q) => syms
      .map((sy) => ({ sy, score: palette.fuzzy(q, sy.name, 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => (q ? b.score - a.score : 0))
      .map(({ sy }) => ({ label: "  ".repeat(Math.min(sy.depth, 4)) + sy.name, detail: `${sy.kind} · line ${sy.line}`, run: () => previewMod?.jumpTo(sy.from) })),
  });
}

// ---------- run the file in the preview (⌘R) ----------
const RUNNERS: [RegExp, string][] = [[/\.py$/i, "python"], [/\.(sh|bash)$/i, "bash"], [/\.zsh$/i, "zsh"], [/\.(js|mjs|cjs)$/i, "node"], [/\.rb$/i, "ruby"], [/\.swift$/i, "swift"], [/\.sql$/i, "sql"]];
function runnable(p: string | null): string {
  if (!p || !p.startsWith("/")) return "";
  const r = RUNNERS.find(([re]) => re.test(p));
  return r && (r[1] !== "sql" || settings.dataPanel) ? r[1] : "";
}
/**
 * Python, shell, Node, Ruby and Swift files run in a free terminal of the project (a new one if
 * every terminal is busy); unsaved edits are saved first. SQL opens in the data panel. If the
 * run fails, the terminal's "Ask Claude" bar takes it from there.
 */
async function runPreviewFile() {
  const p = preview.path;
  const how = runnable(p);
  if (!p || !how) return;
  const pv = await loadPreview();
  if (pv.isDirty(p) && !(await pv.saveFile(p))) return toast(`${basename(p)} changed on disk; save it first.`, "error");
  const ws = tabs.workspaces.find((w) => p.startsWith(w.root + "/")) ?? tabs.activeWs;
  if (how === "sql") {
    const sql = await invoke<{ kind: string; content?: string }>("read_text", { path: p }).catch(() => null);
    localStorage.setItem("fawn-sql-start", sql?.content ?? "");
    return panels.data(ws);
  }
  const dir = p.slice(0, p.lastIndexOf("/"));
  let cmd = how;
  if (how === "python") {
    // The project's own environment when it has one.
    const venvs = [ws.root + "/.venv/bin/python", ws.root + "/venv/bin/python"];
    const found = await invoke<number[]>("paths_exist", { paths: venvs }).catch(() => [0, 0]);
    const i = found.findIndex((x) => x === 1);
    cmd = i >= 0 ? quotePath(venvs[i]) : "python3";
  }
  const free = tabs.wsTabs(ws).find((t) => t.kind === "shell" && !tabs.isBusy(t) && !t.running);
  const t = free ?? await tabs.open(dir, null, false, ws);
  const line = `cd ${quotePath(dir)} && ${cmd} ${quotePath(p)}`;
  // A new shell needs a moment before it reads what is typed.
  setTimeout(() => { void invoke("pty_write", { id: t.ptyId, data: plainText(line) + "\r" }); }, free ? 0 : 600);
  tabs.activate(t);
}

// ---------- recent files (⌘K, ⌘O) ----------
const RECENT_KEY = "fawn-recent-files";
function recentFiles(): string[] { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; } }
function rememberFile(path: string) {
  localStorage.setItem(RECENT_KEY, JSON.stringify([path, ...recentFiles().filter((p) => p !== path)].slice(0, 60)));
}
const relIn = (root: string, p: string) => (p.startsWith(root + "/") ? p.slice(root.length + 1) : tilde(p));
const dirOfRel = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

// ---------- a short message at the bottom of the window ----------
let toastTimer = 0;
function toast(text: string, kind: "" | "error" = "", ms = 3500) {
  let el = document.getElementById("toast");
  if (!el) { el = document.createElement("div"); el.id = "toast"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  el.textContent = text;
  el.className = "on " + kind;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.remove("on"), kind === "error" ? 8000 : ms);
}

// ---------- git from ⌘K ----------
async function gitRun(action: string, done: string, arg?: string) {
  const ws = tabs.activeWs;
  const busy: Record<string, string> = { pull: "Pulling…", push: "Pushing…", fetch: "Fetching…" };
  if (busy[action]) toast(busy[action], "", 60000);
  try {
    const out = await invoke<string>("git_run", { root: ws.root, action, arg: arg ?? null });
    toast(done || out.trim().split("\n").pop() || "Done.");
    void refreshGit();
  } catch (e) { toast(String(e), "error"); }
}
function gitCommitPrompt() {
  const n = tree.git.size;
  palette.openPrompt({
    placeholder: "Commit message", multiline: false,
    hint: `Enter commits all ${n} change${n === 1 ? "" : "s"} in ${tabs.activeWs.name}${gitBranch ? ` on ${gitBranch}` : ""}.`,
    onSubmit: (msg) => { if (msg.trim()) void gitRun("commit-all", "Committed.", msg.trim()); },
    onClose: () => tabs.active?.term.focus(),
  });
}
async function gitBranches() {
  const out = await invoke<string>("git_run", { root: tabs.activeWs.root, action: "branches", arg: null }).catch((e) => { toast(String(e), "error"); return null; });
  if (out === null) return;
  const all = out.split("\n").map((x) => x.trim()).filter((b) => b && !b.endsWith("/HEAD") && b !== "origin");
  const local = new Set(all.filter((b) => !b.includes("/") || !all.includes(b.split("/").slice(1).join("/"))));
  // A remote branch that also exists locally is listed once, as the local one.
  const names = all.filter((b) => { const [r, ...rest] = b.split("/"); return !(rest.length && r === "origin" && all.includes(rest.join("/"))); });
  palette.openList({
    placeholder: `Switch branch${gitBranch ? ` (now on ${gitBranch})` : ""}`,
    empty: "No branch matches.",
    onClose: () => tabs.active?.term.focus(),
    items: (q) => names
      .map((b) => ({ b, score: palette.fuzzy(q, b, 0) }))
      .filter((x) => x.score > 0)
      .sort((a, c) => (q ? c.score - a.score : 0))
      .map(({ b }) => ({ label: b, detail: b === gitBranch ? "current" : local.has(b) ? "" : "remote", run: () => { if (b !== gitBranch) void gitRun("switch", `Switched to ${b.replace(/^origin\//, "")}.`, b); } })),
  });
}
function gitCommands(): Cmd[] {
  if (!gitBranch && !repoWeb && !tree.git.size) return [];
  const n = tree.git.size;
  return [
    { label: n ? `Git: Commit All ${n} Change${n === 1 ? "" : "s"}…` : "Git: Commit…", also: "save kaydet commit", when: () => n > 0, run: () => gitCommitPrompt() },
    { label: "Git: Push", also: "gönder upload publish", run: () => void gitRun("push", "Pushed.") },
    { label: "Git: Pull", also: "çek download update güncelle", run: () => void gitRun("pull", "Up to date with the remote.") },
    { label: "Git: Fetch", run: () => void gitRun("fetch", "Fetched.") },
    { label: "Git: Switch Branch…", also: "dal checkout", run: () => void gitBranches() },
    { label: "Git: New Branch…", also: "dal create", run: () => palette.openPrompt({ placeholder: "New branch name", hint: `Starts from ${gitBranch ?? "the current commit"}; your changes come along.`, multiline: false, onSubmit: (b) => { if (b.trim()) void gitRun("create", `Created and switched to ${b.trim()}.`, b.trim()); }, onClose: () => tabs.active?.term.focus() }) },
    { label: "Git: Stash Changes", also: "sakla", when: () => n > 0, run: () => void gitRun("stash", "Changes stashed. Apply Last Stash brings them back.") },
    { label: "Git: Apply Last Stash", also: "pop", run: () => void gitRun("stash-pop", "Stash applied.") },
    { label: "Git: Undo Last Commit (Keep Changes)", also: "geri al reset", run: async () => {
      if (await ask("The last commit is removed; its changes stay in your files, ready to commit again. If you already pushed it, the remote still has it.", { title: "Undo last commit?", okLabel: "Undo Commit", cancelLabel: "Cancel" })) void gitRun("undo-commit", "Last commit undone. Its changes are still in your files.");
    } },
    ...(gitBranch ? [{ label: "Git: Copy Branch Name", run: () => { void navigator.clipboard.writeText(gitBranch!); toast(`Copied ${gitBranch}.`); } }] : []),
  ];
}

// ---------- terminal and settings commands for ⌘K ----------
function terminalCommands(t: Tab | null, ws: Workspace): Cmd[] {
  if (!t) return [];
  const kind = tabs.effectiveKind(t);
  const agentName = kind === "claude" ? "Claude" : kind === "codex" ? "Codex" : "";
  const plain = () => { const b = t.term.buffer.active; const out: string[] = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? ""); return out.join("\n").replace(/\n+$/, "\n"); };
  const agentTab = t.launched === "claude" || t.kind === "claude" || t.launched === "codex" || t.kind === "codex";
  const who = t.launched === "codex" || t.kind === "codex" ? "Codex" : "Claude";
  return [
    { label: `Show ${who} as Chat`, also: "sohbet chat view görünüm konuşma", when: () => agentTab && t.view !== "chat", run: () => void tabs.setView(t, "chat", true) },
    { label: `Show ${who}'s Terminal`, also: "terminal view görünüm tui", when: () => agentTab && t.view === "chat", run: () => void tabs.setView(t, "terminal", true) },
    { label: "Export Chat as Markdown…", also: "dışa aktar kaydet save md export sohbet", when: () => agentTab && !!t.chat, run: () => void t.chat?.exportMarkdown().then((m) => m && toast(m)).catch((e) => toast(`Could not export: ${e}. Pick a folder you can write to.`, "error")) },
    { label: "Export Chat as PDF…", also: "dışa aktar yazdır print pdf export sohbet", when: () => agentTab && !!t.chat, run: () => void t.chat?.exportPdf().catch((e) => toast(`Could not open the print panel: ${e}.`, "error")) },
    { label: "Rename Terminal…", also: "isim name", run: () => palette.openPrompt({ placeholder: "Terminal name (empty: automatic)", hint: "Enter renames this terminal.", multiline: false, value: t.name ?? "", onSubmit: (v) => tabs.renameTab(t, v), onClose: () => t.term.focus() }) },
    { label: "Duplicate Terminal", also: "copy clone", run: () => void tabs.duplicate(t) },
    { label: "Close Other Terminals", when: () => tabs.wsTabs(ws).length > 1, run: async () => { if (await ask(`Close the other ${tabs.wsTabs(ws).length - 1} terminals in ${ws.name}?`, { title: "Close other terminals?", okLabel: "Close", cancelLabel: "Cancel" })) tabs.closeOthers(t); } },
    { label: "Move Terminal to Project…", when: () => tabs.workspaces.length > 1, run: () => palette.openList({
      placeholder: "Move this terminal to", empty: "No project matches.", onClose: () => t.term.focus(),
      items: (q) => tabs.workspaces.filter((w) => w !== t.ws && palette.fuzzy(q, w.name, 0) > 0).map((w) => ({ label: w.name, detail: tilde(w.root), run: () => tabs.moveToWs(t, w) })),
    }) },
    ...(agentName ? [{ label: `${agentName}: Restart in This Terminal (Continue Session)`, also: "reload yeniden", run: async () => { await closeTab(t); if (!tabs.tabs.includes(t)) void tabs.goAI(kind, true, ws, "continue"); } }] : []),
    { label: "Ask Claude About the Failed Command", also: "error hata fix düzelt", when: () => !!t.failed, run: () => tabs.onAskAboutFailure(t) },
    { label: "Stop What Is Running (⌃C)", also: "interrupt kill cancel durdur", run: () => { void invoke("pty_write", { id: t.ptyId, data: "\x03" }); t.term.focus(); } },
    { label: "Copy All Terminal Text", also: "output", run: () => { void invoke("clipboard_write", { text: plain() }); toast("Copied the whole terminal."); } },
    { label: "Scroll to Top", run: () => t.term.scrollToTop() },
    { label: "Scroll to Bottom", run: () => t.term.scrollToBottom() },
    { label: "Copy Working Folder Path", also: "cwd pwd", run: () => { void navigator.clipboard.writeText(t.cwd); toast(`Copied ${tilde(t.cwd)}.`); } },
    { label: "Open Working Folder in Finder", also: "reveal", run: () => invoke("open_external", { path: t.cwd }) },
    ...(preview.path?.startsWith("/") ? [{ label: "New Terminal in the Previewed File's Folder", run: () => void tabs.open(preview.path!.slice(0, preview.path!.lastIndexOf("/")) || "/") }] : []),
    ...tabs.workspaces.filter((w) => w !== ws).map((w) => ({ label: `Go to Project: ${w.name}`, also: "switch", run: () => tabs.switchWs(w) })),
  ];
}
const TOGGLES: [keyof Settings, string, string][] = [
  ["notifications", "Notifications", "bildirim"],
  ["smartCopy", "Smart Copy (Rejoin Wrapped Lines)", "kopyala"],
  ["copyOnSelect", "Copy on Select", "kopyala"],
  ["cursorBlink", "Blinking Cursor", "imleç"],
  ["confirmQuit", "Ask Before Quitting", "çıkış"],
  ["gitPanel", "Git Changes Row", "git"],
  ["promptLibrary", "Prompt Library", "istem"],
  ["autoVenv", "Activate .venv in New Terminals", "python"],
  ["catchOpen", "Show Files Agents Open in the Preview", "önizleme"],
  ["plainClickFiles", "Open File Links with a Plain Click", "tıkla link"],
  ["dataPanel", "Data Panel (SQL)", "veri"],
  ["formatOnSave", "Format on Save (ruff, black, Prettier)", "biçimlendir format prettier"],
];
function settingCommands(): Cmd[] {
  const list: Cmd[] = TOGGLES.map(([k, name, also]) => {
    const on = settings[k] as boolean;
    return { label: `${on ? "Turn Off" : "Turn On"} ${name}`, also: `setting ayar ${also}`, run: () => { updateSettings({ [k]: !on } as Partial<Settings>); toast(`${name}: ${on ? "off" : "on"}.`); } };
  });
  if (settings.phone) list.push({ label: `${settings.phoneNotify ? "Turn Off" : "Turn On"} iMessage When an Agent Finishes`, also: "setting phone telefon", run: () => updateSettings({ phoneNotify: !settings.phoneNotify }) });
  for (const c of ["bar", "block", "underline"] as const) if (settings.cursorStyle !== c) list.push({ label: `Cursor Style: ${c[0].toUpperCase() + c.slice(1)}`, also: "setting imleç", run: () => updateSettings({ cursorStyle: c }) });
  for (const h of [1, 2, 4, 8]) list.push({ label: `Keep the Mac Awake for ${h} Hour${h === 1 ? "" : "s"}`, also: "uyku sleep caffeinate uyanık", run: () => void keepAwake(h * 60).then(() => toast(`The Mac stays awake for ${h} hour${h === 1 ? "" : "s"}.`)) });
  if (settings.remote) list.push({ label: "Turn Off Phone Control", also: "telefon", run: () => void stopRemote() });
  return list;
}

// ---------- command palette (⌘K): every action in one searchable list ----------
/** `also`: other words that find it (synonyms, Turkish), never shown. */
interface Cmd { label: string; keys?: string; also?: string; when?: () => boolean; run: () => void }
function commands(): Cmd[] {
  const t = tabs.active;
  const ws = tabs.activeWs;
  const agent = (k: "claude" | "codex", mode: "new" | "continue") => () => tabs.goAI(k, true, ws, mode);
  const list: Cmd[] = [
    { label: "New Terminal", keys: "⌘T", run: () => void tabs.open() },
    { label: "Close Terminal", keys: "⌘W", when: () => !!t, run: () => t && void closeTab(t) },
    { label: "Reopen Closed Terminal", keys: "⌘⇧T", run: () => void tabs.reopen() },
    { label: "Split View", keys: "⌘D", run: () => void tabs.split() },
    { label: "Close Split", keys: "⌘⇧D", run: () => tabs.unsplit() },
    { label: "Clear Terminal", keys: "⌘⇧K", when: () => !!t, run: () => t?.term.clear() },
    { label: "Find in Terminal", keys: "⌘F", run: () => openSearch() },
    { label: "Go to Terminal…", keys: "⌘P", run: () => goToTerminal() },
    { label: "Claude ↔ Codex", keys: "⌘J", run: () => tabs.toggleAI() },
    { label: "Claude: New Session", run: agent("claude", "new") },
    { label: "Claude: Continue Last Session", run: agent("claude", "continue") },
    { label: "Codex: New Session", run: agent("codex", "new") },
    { label: "Codex: Continue Last Session", run: agent("codex", "continue") },
    { label: "Ask Claude and Codex Together…", keys: "⌘⇧Enter", run: () => askBothPrompt() },
    { label: "Prompt Library…", keys: "⌘;", when: () => settings.promptLibrary, run: () => void panels.prompts() },
    { label: "Edit Prompts", when: () => settings.promptLibrary, run: () => void panels.editPrompts() },
    { label: "Task Queue", keys: "⌘⇧L", also: "görev sıra", run: () => panels.queue() },
    { label: "Schedule a Task…", also: "zamanla saat timer cron later", when: () => !!t, run: () => panels.queue(t, true) },
    { label: "Running Processes and Memory", run: () => panels.procs() },
    { label: "Save Quick Command…", run: () => saveCommandPrompt() },
    ...ws.commands.map((c, i) => ({ label: `Send ${c}`, keys: i < 9 ? `⌥⌘${i + 1}` : undefined, run: () => tabs.send(c) })),
    { label: "Project Overview", run: () => panels.overview() },
    { label: "Search Everywhere…", keys: "⌘⇧F", run: () => panels.searchEverywhere() },
    { label: "Find and Replace in Files…", keys: "⌘⇧H", run: () => panels.replaceInFiles() },
    { label: "Find a File…", keys: "⌘O", run: () => findFile() },
    { label: "Review Changes", keys: "⌘⇧G", when: () => settings.gitPanel, run: () => panels.review() },
    ...repoCommands(),
    { label: "New File", keys: "⌘N", run: () => scratchFile() },
    { label: "Send Selection to Agent", keys: "⌘L", when: () => !!previewMod?.selection(), run: () => sendSelection() },
    { label: "Save All Files", when: () => preview.dirtyPaths().length > 0, run: () => void loadPreview().then((p) => p.saveAll()) },
    { label: "Next Preview Tab", keys: "⌥⌘→", when: () => tabs.activeWs.open.length > 1, run: () => stepPvTab(1) },
    { label: "Previous Preview Tab", keys: "⌥⌘←", when: () => tabs.activeWs.open.length > 1, run: () => stepPvTab(-1) },
    ...AWAKE_CHOICES.map(([text, min]) => ({ label: `Keep the Mac Awake for ${text.toLowerCase()}`, run: () => void keepAwake(min) })),
    { label: "Let the Mac Sleep Again", when: () => awakeUntil > Date.now() / 1000, run: () => void keepAwake(0) },
    { label: "Query Data…", when: () => settings.dataPanel, run: () => panels.data() },
    { label: "Add Existing Folder as Project…", run: () => void addProject() },
    { label: "New Project…", run: () => panels.newProject() },
    { label: "Rename Project…", run: () => { const el = document.querySelector<HTMLElement>("#tabstrip .tab.active .tname"); if (el) inlineEdit(el, (v) => tabs.renameWs(ws, v)); } },
    { label: "Reveal Project in Finder", run: () => invoke("reveal_in_finder", { path: ws.root }) },
    { label: "Close Project", run: () => void closeProject(ws) },
    ...tabs.workspaces.map((w, i) => ({ label: `Switch to ${w.name}`, keys: i < 9 ? `⌘${i + 1}` : undefined, when: () => w !== ws, run: () => tabs.switchWs(w) })),
    { label: "Show or Hide Sidebar", keys: "⌘B", run: () => { app.classList.toggle("no-side"); setTimeout(() => tabs.layout(), 0); } },
    { label: "Focus Mode", keys: "⌘.", also: "odak sadece sohbet zen", run: () => toggleFocus() },
    ...LIGHTS.map(([n, h]) => ({ label: `Project Light: ${n}`, also: "renk ışık colour color tint", run: () => setLight(tabs.activeWs, h) })),
    { label: "Project Light: From the Name", also: "renk ışık colour color", run: () => setLight(tabs.activeWs, null) },
    { label: "Preview: Use the Whole Window", keys: "⌘⇧M", run: () => toggleWide() },
    { label: "Close Preview", keys: "Esc", run: () => closePreview() },
    { label: "Bigger Text", keys: "⌘+", run: () => zoom(1) },
    { label: "Smaller Text", keys: "⌘−", run: () => zoom(-1) },
    { label: "Actual Text Size", keys: "⌘0", run: () => updateSettings({ fontSize: 13, previewFontSize: 12 }) },
    { label: "Settings", keys: "⌘,", run: () => openSettings() },
    { label: "Phone Control…", run: () => openSettings() },
    { label: "Check for Updates…", run: () => void checkForUpdate(true) },
    { label: "Fawn on GitHub", run: () => openUrl("https://github.com/kaan4dev/fawn") },
    ...(DONATE_URL ? [{ label: "Buy Me a Coffee", run: () => openUrl(DONATE_URL) }] : []),
    { label: "Edit Selection with Claude…", keys: "⌘K", also: "ai rewrite refactor değiştir", when: () => !!previewMod?.selection()?.text, run: () => void previewMod?.inlineEdit() },
    { label: "Show File History", also: "versions geçmiş restore eski sürüm undo", when: () => !!preview.path?.startsWith("/"), run: () => previewOpen("history:" + preview.path) },
    { label: "Go to Symbol in File…", keys: "⌘⇧O", also: "function outline fonksiyon", when: () => !!preview.path?.startsWith("/"), run: () => void goToSymbol() },
    { label: "Run This File", keys: "⌘R", also: "çalıştır execute", when: () => !!runnable(preview.path), run: () => void runPreviewFile() },
    { label: "Open Recent File…", keys: "⌘O", also: "son dosya", run: () => findFile() },
    ...gitCommands(),
    ...terminalCommands(t, ws),
    ...settingCommands(),
  ];
  return list.filter((c) => !c.when || c.when());
}
/** Commands you ran from ⌘K, most recent first: they lead the list when nothing is typed. */
const USED_KEY = "fawn-palette-used";
function usedCommands(): string[] { try { return JSON.parse(localStorage.getItem(USED_KEY) || "[]"); } catch { return []; } }
function noteUsed(label: string) { localStorage.setItem(USED_KEY, JSON.stringify([label, ...usedCommands().filter((l) => l !== label)].slice(0, 30))); }
/** Files for ⌘K: what the agent just changed, then what you opened lately (this project first). */
function paletteFiles(): palette.PItem[] {
  const ws = tabs.activeWs, t = tabs.active;
  const changed = t?.lastRun?.files ?? [];
  const agent = t ? (tabs.effectiveKind(t) === "codex" ? "Codex" : "Claude") : "the agent";
  const seen = new Set<string>();
  const item = (p: string, why: string): palette.PItem => {
    const rel = relIn(ws.root, p);
    return { label: `Open ${rel.slice(rel.lastIndexOf("/") + 1)}`, detail: [dirOfRel(rel), why].filter(Boolean).join(" · "), run: () => tree.onFile(p) };
  };
  const out: palette.PItem[] = [];
  for (const p of changed) if (!seen.has(p)) { seen.add(p); out.push(item(p, `changed by ${agent}`)); }
  const recent = recentFiles();
  for (const p of [...recent.filter((x) => x.startsWith(ws.root + "/")), ...recent]) if (!seen.has(p)) { seen.add(p); out.push(item(p, "recent")); }
  return out;
}
function commandPalette() {
  palette.openList({
    placeholder: "Type a command or a file name",
    empty: "No command or recent file matches. ⌘O searches every file.",
    onClose: () => tabs.active?.term.focus(),
    items: (q) => {
      const used = usedCommands();
      const cmds = commands().map((c) => {
        const run = () => { noteUsed(c.label); c.run(); };
        let score = palette.fuzzy(q, c.label, 0);
        // Hidden words count too, a bit less than the label.
        if (q && c.also) score = Math.max(score, palette.fuzzy(q, c.also, 0) * 0.9);
        const u = used.indexOf(c.label);
        if (q && score > 0 && u >= 0) score += Math.max(0, 3 - u * 0.2);
        return { item: { label: c.label, detail: c.keys ?? (u >= 0 && u < 5 && !q ? "recent" : ""), run }, score, u };
      }).filter((x) => x.score > 0);
      if (!q) {
        // Recently used first, then everything in its usual order.
        const recent = cmds.filter((x) => x.u >= 0 && x.u < 5).sort((a, b) => a.u - b.u);
        return [...recent, ...cmds.filter((x) => !recent.includes(x))].map((x) => x.item);
      }
      const files = paletteFiles().map((f) => ({ item: f, score: palette.fuzzy(q, f.label.slice(5), 0) * 0.95, u: -1 })).filter((x) => x.score > 0).slice(0, 12);
      return [...cmds, ...files].sort((a, b) => b.score - a.score).map((x) => x.item);
    },
  });
}

// ---------- zoom ----------
function zoom(d: number) {
  updateSettings({ fontSize: settings.fontSize + d, previewFontSize: settings.previewFontSize + d });
}

// ---------- terminal search (⌘F) ----------
const sbar = $("search");
const sInput = $<HTMLInputElement>("search-input");
const sCount = $("search-count");
let searchTab: Tab | null = null;
const SEARCH_DECOR = { matchBackground: "#4a4430", activeMatchBackground: "#8a6d2b", matchOverviewRuler: "#e3c27f", activeMatchColorOverviewRuler: "#f5b94a" };
function openSearch() {
  searchTab = tabs.active;
  if (!searchTab) return;
  sbar.classList.remove("hidden");
  const sel = searchTab.term.getSelection();
  if (sel && !sel.includes("\n")) sInput.value = sel;
  sInput.focus();
  sInput.select();
  runSearch(true);
}
function closeSearch() {
  sbar.classList.add("hidden");
  searchTab?.search.clearDecorations();
  searchTab?.term.focus();
  searchTab = null;
}
function runSearch(forward: boolean, incremental = false) {
  const t = searchTab;
  if (!t) return;
  const q = sInput.value;
  if (!q) { t.search.clearDecorations(); sCount.textContent = ""; return; }
  const opts = { caseSensitive: /[A-Z]/.test(q), incremental, decorations: SEARCH_DECOR };
  const found = forward ? t.search.findNext(q, opts) : t.search.findPrevious(q, opts);
  if (!found) sCount.textContent = "No results";
}
sInput.addEventListener("input", () => runSearch(true, true));
sInput.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter") { e.preventDefault(); runSearch(!e.shiftKey); }
  else if (e.key === "Escape") closeSearch();
  else if (e.metaKey && e.key.toLowerCase() === "g") { e.preventDefault(); runSearch(!e.shiftKey); }
});
$("search-prev").onclick = () => runSearch(false);
$("search-next").onclick = () => runSearch(true);
$("search-close").onclick = closeSearch;
tabs.onSearchResults = (t, idx, count) => {
  if (t !== searchTab) return;
  sCount.textContent = count ? `${idx + 1} of ${count}` : sInput.value ? "No results" : "";
};

// ---------- running servers ----------
interface Server { pid: number; port: number; command: string; cwd: string | null }
let lastServerSig = "";
async function refreshServers() {
  if (document.hidden || !tabs.activeWs) return;
  const root = tabs.activeWs.root;
  const all = await invoke<Server[]>("listening_servers");
  // A server belongs to this project when it runs from inside the project folder.
  const mine = all.filter((s) => s.cwd && (s.cwd === root || s.cwd.startsWith(root + "/")));
  lastServers = mine;
  const sig = root + "|" + mine.map((s) => `${s.pid}:${s.port}`).join(",");
  if (sig === lastServerSig) return;
  lastServerSig = sig;
  const box = $("servers");
  box.replaceChildren(...mine.map((s) => {
    const row = document.createElement("div");
    row.className = "server";
    row.innerHTML = `<span class="dot"></span><button class="port"></button><span class="proc"></span><button class="stop" title="Stop this server">Stop</button>`;
    const url = `http://localhost:${s.port}`;
    const port = row.querySelector<HTMLElement>(".port")!;
    port.textContent = `:${s.port}`;
    port.title = `Preview ${url} here. ⌥-click opens it in your browser.`;
    port.onclick = (e) => (e.altKey ? openUrl(url) : previewOpen(url));
    row.querySelector(".proc")!.textContent = s.command;
    row.querySelector<HTMLElement>(".stop")!.onclick = async () => {
      if (!(await ask(`Stop ${s.command} on port ${s.port}?`, { title: "Stop server?", kind: "warning", okLabel: "Stop", cancelLabel: "Cancel" }))) return;
      try { await invoke("stop_server", { pid: s.pid }); } catch (err) { message(String(err), { title: "Could not stop the server", kind: "error" }); }
      lastServerSig = "";
      setTimeout(refreshServers, 600);
    };
    return row;
  }));
  box.classList.toggle("hidden", !mine.length);
}
setInterval(refreshServers, 4000);

// ---------- settings (⌘,) ----------
const dlg = $<HTMLDialogElement>("settings");
function openSettings() {
  const f = dlg.querySelector("form")!;
  for (const [k, v] of Object.entries(settings)) {
    const input = f.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | null;
    if (!input) continue;
    if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = Boolean(v);
    else input.value = String(v);
  }
  (f.elements.namedItem("yoloClaude") as HTMLInputElement).checked = yolo("claude");
  (f.elements.namedItem("yoloCodex") as HTMLInputElement).checked = yolo("codex");
  $("about-version").textContent = appVersion;
  void drawRemote();
  dlg.showModal();
}
dlg.querySelector("form")!.addEventListener("input", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.name === "yoloClaude") return setYolo("claude", input.checked);
  if (input.name === "yoloCodex") return setYolo("codex", input.checked);
  if (!(input.name in settings)) return;
  const cur = (settings as any)[input.name];
  updateSettings({ [input.name]: typeof cur === "boolean" ? input.checked : typeof cur === "number" ? Number(input.value) : input.value } as any);
});
$("settings-done").onclick = () => dlg.close();
$("about-link").onclick = (e) => { e.preventDefault(); openUrl("https://github.com/kaan4dev/fawn"); };
$("settings-reset").onclick = () => { resetSettings(); dlg.close(); openSettings(); };
$("settings-update").onclick = () => checkForUpdate(true);
if (DONATE_URL) { $("settings-donate").classList.remove("hidden"); $("settings-donate").onclick = () => openUrl(DONATE_URL); }
$("phone-test").onclick = async () => {
  try { await invoke("send_imessage", { to: settings.phone, text: "Fawn will message you here when Claude or Codex finishes." }); message("Sent. Check your phone.", { title: "iMessage" }); }
  catch (e) { message(String(e), { title: "iMessage", kind: "error" }); }
};
dlg.addEventListener("close", () => tabs.active?.term.focus());
listen("open-settings", openSettings);
listen("check-updates", () => checkForUpdate(true));
let appVersion = "";
import("@tauri-apps/api/app").then((m) => m.getVersion()).then((v) => (appVersion = v));
onSettings(() => requestAnimationFrame(() => tabs.layout()));

// ---------- notifications: an agent finished while you were elsewhere ----------
let canNotify = false;
(async () => {
  canNotify = await isPermissionGranted();
  if (!canNotify) canNotify = (await requestPermission()) === "granted";
})();
/**
 * Notify on the Mac and, if turned on, by iMessage. `phone` replaces `detail` in the iMessage:
 * text taken from an agent's reply stays on the Mac (it could quote a token or a secret).
 */
function tell(t: Tab, what: string, detail: string, phone = detail) {
  if (document.hasFocus() && tabs.visible().includes(t)) return; // you are looking at it
  if (canNotify && settings.notifications) sendNotification({ title: what, body: `${t.ws.name}.${detail}` });
  if (settings.phoneNotify && settings.phone) void invoke("send_imessage", { to: settings.phone, text: `Fawn: ${what} in ${t.ws.name}.${phone}` }).catch(() => {});
}
tabs.onFinished = (t, files, reply) => {
  if (t.askFrom !== "reply") flashDone();
  const names = files.slice(0, 3).map((f) => f.split("/").pop()).join(", ");
  const changed = files.length ? ` Changed ${files.length} file${files.length === 1 ? "" : "s"}.` : "";
  if (t.askFrom === "reply") return tell(t, `${tabs.title(t)} is asking you`, ` ${t.asking}`, " It is waiting for your answer.");
  if (reply) return tell(t, `${tabs.title(t)} is done`, ` ${gist(reply)}${changed}`, changed);
  tell(t, `${tabs.title(t)} is done`, files.length ? ` Changed ${files.length} file${files.length === 1 ? "" : "s"}: ${names}${files.length > 3 ? "…" : ""}.` : "");
};
// A permission prompt or a multiple-choice question on an agent's screen.
tabs.onAsking = (t, q) => {
  if (isPermission(q)) tell(t, `${tabs.title(t)} needs your OK`, ` ${q}`, " It is waiting for your OK.");
  else tell(t, `${tabs.title(t)} is asking you`, ` ${q}`, " It is waiting for your answer.");
};
// A queue tells you once, when its last task is done (each step is visible in the sidebar),
// and whenever a task ended on a question (the queue goes on; the question stays in the list).
/** A terminal where Claude or Codex is really running now in this project (not one that has exited). */
function runningAgent(ws: Workspace): Tab | undefined {
  const live = (t: Tab) => t.kind === "claude" || t.kind === "codex";
  return ws.mru.find((t) => t.kind === "claude") ?? ws.mru.find(live);
}
/**
 * "Ask Claude" on a failed command: type the command, where it ran, its exit status and its
 * output into Claude, without Enter, so you add what you want ("fix it"). Claude is started
 * first when it is not running in the project.
 */
tabs.onAskAboutFailure = async (from) => {
  const f = from.failed;
  if (!f) return;
  const ws = from.ws;
  let t = runningAgent(ws);
  if (!t) {
    toast("Starting Claude…");
    await tabs.goAI("claude", true, ws, "new");
    // Wait until Claude is up and has drawn its screen.
    for (let i = 0; i < 60 && !(t = runningAgent(ws)); i++) await new Promise((r) => setTimeout(r, 500));
    if (t) for (let i = 0; i < 20 && performance.now() - t.lastOutput < 1500; i++) await new Promise((r) => setTimeout(r, 500));
  }
  if (!t) return toast("Claude did not start. Start it with ⌘J and try again.", "error");
  const where = f.cwd.startsWith(ws.root) ? (f.cwd === ws.root ? "the project folder" : f.cwd.slice(ws.root.length + 1)) : tilde(f.cwd);
  const secs = Math.round(f.ms / 1000);
  const text = `This command failed in ${where} (exit ${f.status}${secs >= 5 ? `, after ${secs} s` : ""}):\n\n$ ${f.cmd}\n\`\`\`\n${f.output.replace(/\`\`\`/g, "ʼʼʼ") || "(no output)"}\n\`\`\`\n`;
  // A paste: new lines never send it, control characters cannot end it early.
  void invoke("pty_write", { id: t.ptyId, data: "\x1b[200~" + plainText(text) + "\x1b[201~" });
  from.failed = null;
  tabs.drawFailed(from);
  tabs.activate(t);
};
tabs.onScheduled = (t, s, why) => {
  const short = s.text.length > 80 ? s.text.slice(0, 79) + "…" : s.text;
  const agent = s.kind === "codex" ? "Codex" : s.kind === "claude" ? "Claude" : "the terminal";
  // Sent on time: a notification only, quiet when you are looking at it.
  if (!why) return tell(t, `Scheduled task sent to ${tabs.title(t)}`, ` ${short}`);
  const reason = why === "late" ? "Its time passed while the Mac was asleep or Fawn was closed." : `${agent} was not running in this terminal.`;
  // Not sent: always say so, even when Fawn is in front.
  if (canNotify && settings.notifications) sendNotification({ title: `Scheduled task not sent`, body: `${t.ws.name}: ${short} ${reason} It is waiting in the task queue.` });
  if (settings.phoneNotify && settings.phone) void invoke("send_imessage", { to: settings.phone, text: `Fawn: a scheduled task in ${t.ws.name} was not sent. ${reason} It is waiting in the task queue.` }).catch(() => {});
};
tabs.onQueueStep = (t, queueDone, task) => {
  if (task.asked) {
    const next = queueDone ? "" : " The queue went on to the next task.";
    tell(t, `${tabs.title(t)} asked a question`, ` ${task.asked}${next}`, ` Open the task queue to read it.${next}`);
  }
  else if (queueDone) tell(t, `${tabs.title(t)} finished its task queue`, ` ${t.queue?.items.length ?? 0} tasks done.`);
};

// ---------- low memory: say so once in a while, with what Fawn's terminals hold ----------
let memWarned = 0;
setInterval(async () => {
  if (Date.now() - memWarned < 2 * 3600_000 || !canNotify || !settings.notifications) return;
  const p = await invoke<import("./procs").Procs>("processes").catch(() => null);
  if (!p || p.free_pct < 0 || p.free_pct >= 10 && p.swap_mb < 4096) return;
  memWarned = Date.now();
  const ours = p.rows.reduce((n, r) => n + r.mb, 0);
  const top = [...p.rows].filter((r) => r.depth > 0).sort((a, b) => b.mb - a.mb)[0];
  const { size, describe } = await import("./procs");
  sendNotification({
    title: "Memory is running low",
    body: `${p.free_pct}% free, swap ${size(p.swap_mb)}. Fawn's terminals use ${size(ours)}${top ? `, most of it ${describe(top.command).name} (${size(top.mb)})` : ""}. ⌘K › Running Processes to stop what you no longer need.`,
  });
}, 60_000);

// ---------- phone control: answer requests relayed by the Rust server ----------
interface RemoteAsk { id: number; action: string; body: string; deadline: number }
const KEYS: Record<string, string> = { enter: "\r", esc: "\x1b", up: "\x1b[A", down: "\x1b[B", tab: "\t", "ctrl-c": "\x03" };
function phoneStatus(t: Tab) {
  if (performance.now() - t.lastOutput < 1500) return "busy";
  return t.unseen ? "ready" : "";
}
listen<RemoteAsk>("remote-request", ({ payload: { id, action, body, deadline } }) => {
  let b: any = {};
  try { b = JSON.parse(body || "{}"); } catch { /* empty */ }
  const tab = b.key !== undefined ? tabs.tabs.find((t) => t.key === Number(b.key)) : undefined;
  // Logged only once it has happened: a refused request is not reported as done.
  const what = describe(action, b, tab);
  const reply = (status: number, data: unknown) => {
    // Reading a file is logged without a notification: browsing would ring for every file.
    if (status < 300 && what) logPhone(what, action !== "file");
    return invoke("remote_respond", { id, status, body: JSON.stringify(data) });
  };
  // A request that was on its way when phone control turned off does nothing, and neither does
  // one the server already gave up on (the phone was told it failed and may send it again).
  if (!settings.remote) return reply(410, { error: "Phone control is off on the Mac." });
  if (Date.now() > deadline) return reply(504, { error: "Fawn did not answer in time." });
  if (tab && ["send", "choose", "key", "attach", "command"].includes(action)) tabs.answered(tab);
  if (action === "state") {
    return reply(200, {
      active: tabs.workspaces.indexOf(tabs.activeWs),
      projects: tabs.workspaces.map((w) => ({
        name: w.name, path: pretty(w.root), commands: w.commands, hue: projectHue(w),
        // The project's drawn mark (from Fawn's own set), or "" for its letter.
        mark: (() => { const c = w.icon ?? (defaultIcon(w.name) ? "builtin:" + defaultIcon(w.name) : ""); return c.startsWith("builtin:") ? c.slice(8) : ""; })(),
        terminals: tabs.wsTabs(w).map((t) => ({
          key: t.key, title: tabs.title(t), kind: tabs.effectiveKind(t), cwd: pretty(t.cwd), status: phoneStatus(t),
          queue: t.queue?.items.length ? `${Math.min(t.queue.done, t.queue.items.length)}/${t.queue.items.length}` : "",
          changed: t.lastRun?.files.length ?? 0,
        })),
      })),
    });
  }
  if (action === "agent" && (b.kind === "claude" || b.kind === "codex") && Number.isInteger(b.project)) {
    const ws = tabs.workspaces[b.project];
    if (!ws) return reply(404, { error: "That project is closed." });
    // Go to the project's agent, or start one, then answer with its terminal.
    void tabs.goAI(b.kind, false, ws).then(() => {
      const t = ws.mru.find((x) => tabs.effectiveKind(x) === b.kind);
      reply(200, { key: t?.key ?? null });
    });
    return;
  }
  // Reading files: only inside an open project, checked again in Rust (phonefs.rs).
  if (action === "files" || action === "file" || action === "find") {
    const ws = Number.isInteger(b.project) ? tabs.workspaces[b.project] : undefined;
    if (!ws) return reply(404, { error: "That project is closed." });
    const rel = typeof b.path === "string" && b.path.length < 4096 ? b.path : "";
    void (async () => {
      try {
        if (action === "files") return reply(200, { entries: await invoke("phone_list", { root: ws.root, rel }) });
        if (action === "find") {
          const all = await invoke<string[]>("list_files", { root: ws.root });
          const rels = all.map((p) => relTo(ws.root, p)).filter((p): p is string => !!p);
          return reply(200, { files: rankFiles(rels, String(b.query ?? "").slice(0, 200)) });
        }
        const f = await invoke<{ kind: string; content?: string }>("phone_read", { root: ws.root, rel });
        // Markdown is rendered here, sanitised, so the phone needs no libraries.
        if (f.kind === "text" && /\.(md|markdown|mdx)$/i.test(rel) && !b.source) {
          const { marked } = await import("marked");
          return reply(200, { ...f, html: await safeHtml(await marked.parse(f.content ?? "")) });
        }
        reply(200, f);
      } catch (e) { reply(400, { error: String(e) }); }
    })();
    return;
  }
  if (!tab) return reply(404, { error: "That terminal is closed." });
  if (action === "tail") {
    const lines = colorLines(tab.term, 140);
    const prompt = detectChoices(lines.map((segs) => segs.map((x) => x[0]).join("")));
    const q = tab.queue;
    return reply(200, {
      title: tabs.title(tab), project: tab.ws.name, kind: tabs.effectiveKind(tab), status: phoneStatus(tab), lines, prompt,
      queue: q ? { items: q.items.map((x) => x.text), done: q.done, running: q.running } : null,
      project_index: tabs.workspaces.indexOf(tab.ws),
      schedule: tab.schedule.map((x) => ({ text: x.text, when: describeWhen(x) })),
      changed: (tab.lastRun?.files ?? []).map((p) => relTo(tab.ws.root, p)).filter((p) => p),
    });
  }
  if (action === "send" && typeof b.text === "string" && b.text.length <= 20000) {
    // Typed text only: control characters and escape sequences go through the fixed key list.
    if (b.enter) tabs.sendPrompt(tab, b.text); else invoke("pty_write", { id: tab.ptyId, data: plainText(b.text) });
    return reply(200, {});
  }
  if (action === "choose" && validChoice(b.send)) { invoke("pty_write", { id: tab.ptyId, data: b.send }); return reply(200, {}); }
  if (action === "attach" && typeof b.path === "string") { invoke("pty_write", { id: tab.ptyId, data: quotePath(b.path) + " " }); return reply(200, { path: b.path }); }
  if (action === "queue-add" && typeof b.text === "string" && b.text.length <= 50000) {
    const items = b.text.split(/\n\s*\n/).map((x: string) => x.trim()).filter(Boolean);
    if (tab.queue && tab.queue.done < tab.queue.items.length) { tab.queue.items.push(...newTasks(items)); tab.queue.fromPhone = true; }
    else tab.queue = { items: newTasks(items), done: 0, running: false, fromPhone: true };
    tabs.save(); tabs.onChange();
    return reply(200, {});
  }
  if (action === "queue-start") { if (tab.queue) tab.queue.fromPhone = true; tabs.startQueue(tab); return reply(200, {}); }
  if (action === "queue-pause") { if (tab.queue) { tab.queue.running = false; tabs.save(); tabs.onChange(); } return reply(200, {}); }
  if (action === "key" && typeof b.name === "string" && Object.prototype.hasOwnProperty.call(KEYS, b.name)) { invoke("pty_write", { id: tab.ptyId, data: KEYS[b.name] }); return reply(200, {}); }
  if (action === "command" && tab.ws.commands.includes(b.cmd)) {
    invoke("pty_write", { id: tab.ptyId, data: b.cmd });
    setTimeout(() => invoke("pty_write", { id: tab.ptyId, data: "\r" }), 80);
    return reply(200, {});
  }
  reply(400, { error: "Not allowed." });
});

interface RemoteInfo { on: boolean; url: string | null; qr: string | null; via: "tailscale" | "wifi" | null; awake: boolean; until: number; has_pin: boolean; tailscale: boolean }

// Activity log: every action from the phone and every security event, kept on this Mac.
interface LogEntry { at: number; text: string }
let phoneLog: LogEntry[] = [];
invoke<string>("read_state", { name: "phone-log" }).then((t) => { try { phoneLog = JSON.parse(t || "[]"); } catch { phoneLog = []; } });
function logPhone(text: string, notify = true) {
  phoneLog.push({ at: Date.now(), text });
  phoneLog = phoneLog.slice(-300);
  void invoke("write_state", { name: "phone-log", text: JSON.stringify(phoneLog) });
  if (notify && canNotify) sendNotification({ title: "Fawn phone control", body: text });
  if (dlg.open) void drawRemote();
}
/** When phone control ends, queues the phone started stop too. */
function pausePhoneQueues() {
  for (const t of tabs.tabs) if (t.queue?.fromPhone && t.queue.running) { t.queue.running = false; logPhone(`Paused the queue of ${tabs.title(t)} in ${t.ws.name}, started from the phone.`, false); }
  tabs.save(); tabs.onChange();
}
listen<{ kind: string; detail: string }>("remote-event", ({ payload }) => {
  // Wrong PINs count for the whole window, across restarts of phone control and of Fawn.
  if (payload.kind === "pin-failed") updateSettings({ remotePinFailures: settings.remotePinFailures + 1 });
  logPhone(payload.detail);
  if (payload.kind === "locked" || payload.kind === "expired") { updateSettings({ remote: false, remoteUntil: 0 }); pausePhoneQueues(); if (dlg.open) void drawRemote(); }
});
const describe = (action: string, b: any, tab?: Tab) => {
  const where = tab ? `${tabs.title(tab)} in ${tab.ws.name}` : "";
  switch (action) {
    // The text itself is never logged or shown in notifications (they can appear on the lock screen).
    case "send": return `Sent a message (${String(b.text ?? "").length} characters) to ${where}`;
    case "command": return `Ran ${b.cmd} in ${where}`;
    case "key": return `Pressed ${String(b.name).toUpperCase()} in ${where}`;
    case "choose": return `Answered option ${b.send} in ${where}`;
    case "attach": return `Sent a photo to ${where}`;
    case "agent": return `Opened ${b.kind === "codex" ? "Codex" : "Claude"} in ${tabs.workspaces[b.project]?.name ?? "a project"}`;
    case "queue-add": return `Added tasks to the queue of ${where}`;
    case "queue-start": return `Started the queue of ${where}`;
    case "queue-pause": return `Paused the queue of ${where}`;
    case "file": return `Read ${String(b.path ?? "").slice(0, 200)} in ${tabs.workspaces[b.project]?.name ?? "a project"}`;
    default: return "";
  }
};

async function startRemote(): Promise<RemoteInfo> {
  const until = Math.floor(Date.now() / 1000) + settings.remoteHours * 3600;
  // Turning it on by hand starts a new window with five PIN tries.
  const info = await invoke<RemoteInfo>("remote_start", { opts: { keepAwake: settings.keepAwake, wifi: false, until, failures: 0 } });
  updateSettings({ remote: true, remoteUntil: until, remotePinFailures: 0 });
  logPhone(`Phone control turned on through Tailscale until ${new Date(until * 1000).toLocaleString()}.`, false);
  return info;
}
/**
 * Restart within the same window (new sessions, same deadline and PIN count). If that fails,
 * phone control is already off: say so and pause the phone's queues, never leave it half on.
 */
async function restartRemote() {
  try {
    await invoke("remote_start", { opts: { keepAwake: settings.keepAwake, wifi: false, until: settings.remoteUntil, failures: settings.remotePinFailures } });
  } catch (e) {
    await stopRemote(`Phone control turned off: it could not restart (${e}).`);
    throw e;
  }
}
async function stopRemote(reason = "Phone control turned off.") {
  await invoke("remote_stop");
  updateSettings({ remote: false, remoteUntil: 0 });
  pausePhoneQueues();
  logPhone(reason, false);
}

async function drawRemote(info?: RemoteInfo) {
  info ??= await invoke<RemoteInfo>("remote_info");
  const box = $("remote-box");
  box.replaceChildren();
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const btn = (label: string, run: () => void, primary = false) => { const b = el("button", primary ? "primary" : "", label); b.type = "button"; b.onclick = run; return b; };
  const help = (text: string) => box.appendChild(el("p", "help", text));
  const fail = (e: unknown) => message(String(e), { title: "Phone control", kind: "error" });

  // PIN: always required.
  const pinRow = el("div", "remote-pin");
  const pin = el("input"); pin.type = "password"; pin.inputMode = "numeric"; pin.maxLength = 6; pin.placeholder = info.has_pin ? "••••••" : "6 digits"; pin.autocomplete = "off";
  pinRow.append(el("span", "", info.has_pin ? "PIN is set" : "Set a PIN"), pin, btn(info.has_pin ? "Change PIN" : "Set PIN", async () => {
    try {
      await invoke("remote_set_pin", { pin: pin.value });
      pin.value = "";
      logPhone("The phone PIN was changed.", false);
      // A running server read the old PIN at start: restart it (same pairing, same deadline).
      if (info!.on && settings.remoteUntil > Date.now() / 1000) await restartRemote();
      else if (info!.on) await stopRemote("Phone control turned off: its time limit had passed.");
      void drawRemote();
    }
    catch (e) { fail(e); }
  }));
  box.appendChild(pinRow);
  help("The phone asks for this PIN before anything else. Five wrong PINs turn phone control off.");

  if (!info.on) {
    const opts = el("div", "remote-opts");
    const hours = el("select");
    for (const h of [1, 4, 12, 24]) hours.appendChild(Object.assign(el("option", "", `${h} hour${h === 1 ? "" : "s"}`), { value: String(h) }));
    hours.value = String(settings.remoteHours);
    hours.onchange = () => updateSettings({ remoteHours: Number(hours.value) });
    const lab = el("label", ""); lab.append(el("span", "", "Turn off after "), hours);
    opts.appendChild(lab);
    box.appendChild(opts);
    if (!info.tailscale) help("Tailscale is not running on this Mac. Phone control works only through Tailscale: open it and sign in, on the Mac and on the phone.");
    box.appendChild(btn("Turn On Phone Control", async () => {
      try { await drawRemote(await startRemote()); } catch (e) { fail(e); }
    }, true));
  } else {
    if (info.qr) { const qr = el("div", "remote-qr"); qr.innerHTML = info.qr; box.appendChild(qr); } // SVG made by Fawn from the pairing link
    help(`Through Tailscale (encrypted, from anywhere). Turns off ${new Date(info.until * 1000).toLocaleString()}. Scan with the iPhone camera, open in Safari, then Share › Add to Home Screen.`);
    const row = el("div", "remote-actions");
    row.append(
      btn("Turn Off", async () => { await stopRemote(); void drawRemote(); }),
      btn("Sign Out Phones", async () => {
        // Restarting drops every session: each phone must enter the PIN again.
        try { await restartRemote(); logPhone("Signed out all phones; they need the PIN again.", false); } catch (e) { fail(e); }
        void drawRemote();
      }),
      btn("Reset Pairing", async () => {
        if (!(await ask("Phones paired before will stop working. You will need to scan the new code.", { title: "Reset pairing?", okLabel: "Reset", cancelLabel: "Cancel" }))) return;
        logPhone("Pairing was reset; old phone links no longer work.", false);
        try { void drawRemote(await invoke<RemoteInfo>("remote_reset", { failures: settings.remotePinFailures })); }
        catch (e) { await stopRemote(`Phone control turned off: it could not restart with the new pairing (${e}).`); fail(e); void drawRemote(); }
      }),
    );
    box.appendChild(row);
  }

  const awake = el("label", "check");
  const awakeBox = el("input"); awakeBox.type = "checkbox"; awakeBox.checked = settings.keepAwake;
  awakeBox.onchange = () => updateSettings({ keepAwake: awakeBox.checked });
  awake.append(awakeBox, document.createTextNode(" Keep this Mac awake while phone control is on (plugged in; closing the lid still sleeps)"));
  box.append(awake);
  if (!info.tailscale) {
    const p = el("p", "help");
    const link = el("a", "", "Get Tailscale (free for personal use)"); (link as HTMLAnchorElement).href = "#";
    link.onclick = (e) => { e.preventDefault(); openUrl("https://tailscale.com/download/mac"); };
    p.append(link, document.createTextNode(". Turn on two-step verification in your Tailscale account."));
    box.appendChild(p);
  }

  // Activity log
  const logBox = el("div", "remote-log");
  logBox.appendChild(el("p", "help", "Activity"));
  const recent = phoneLog.slice(-15).reverse();
  if (!recent.length) logBox.appendChild(el("p", "help", "Nothing yet."));
  for (const e of recent) {
    const row = el("div", "remote-log-row");
    row.append(el("span", "when", new Date(e.at).toLocaleString()), el("span", "", e.text));
    logBox.appendChild(row);
  }
  box.appendChild(logBox);
}
// Resume phone control after a restart only inside the window that was set; restarting never extends it.
if (settings.remote) {
  if (settings.remoteUntil > Date.now() / 1000) {
    invoke("remote_start", { opts: { keepAwake: settings.keepAwake, wifi: false, until: settings.remoteUntil, failures: settings.remotePinFailures } })
      .then(() => logPhone(`Phone control is on again after Fawn restarted, until ${new Date(settings.remoteUntil * 1000).toLocaleString()}.`))
      .catch((e) => { updateSettings({ remote: false, remoteUntil: 0 }); pausePhoneQueues(); logPhone(`Phone control did not restart: ${e}`); });
  } else updateSettings({ remote: false, remoteUntil: 0 });
}

// ---------- quitting: ask first when something is still running ----------
async function confirmQuit(): Promise<boolean> {
  const busy = settings.confirmQuit ? tabs.tabs.filter((t) => tabs.isBusy(t)) : [];
  if (!busy.length) return true;
  const names = [...new Set(busy.map((t) => `${tabs.title(t)} (${t.ws.name})`))].slice(0, 4).join(", ");
  return ask(`${busy.length} terminal${busy.length === 1 ? " is" : "s are"} still running: ${names}. Quitting stops ${busy.length === 1 ? "it" : "them"}.`,
    { title: "Quit Fawn?", kind: "warning", okLabel: "Quit", cancelLabel: "Cancel" });
}
async function quit() {
  if (!(await confirmQuit())) return;
  const dirty = preview.dirtyPaths();
  if (dirty.length) {
    const names = dirty.slice(0, 4).map((p) => p.split("/").pop()).join(", ") + (dirty.length > 4 ? "…" : "");
    const c = await unsavedChoice(dirty.length === 1 ? `${names} has changes you have not saved.` : `${dirty.length} files have changes you have not saved: ${names}.`,
      "Save before quitting?", dirty.length === 1 ? "Save" : "Save All", "Don't Save");
    if (c === "cancel") return;
    if (c === "save" && !(await (await loadPreview()).saveAll())) return;
  }
  await preview.confirmLeave();
  await tabs.persist();
  invoke("quit_app");
}
listen("quit-requested", quit);
getCurrentWindow().onCloseRequested(async (e) => { e.preventDefault(); await quit(); });
// Also keep a recent copy in case Fawn is ever closed without a chance to save.
setInterval(() => { if (!document.hidden) void tabs.persist(); }, 120000);
addEventListener("blur", () => void tabs.persist());

// ---------- updates: check GitHub releases once at launch ----------
async function checkForUpdate(manual = false) {
  if (import.meta.env.DEV) { if (manual) message("Updates are checked in the installed app, not in development.", { title: "Fawn" }); return; }
  try {
    const update = await check();
    if (!update) { if (manual) message(`You have the latest version of Fawn (${appVersion}).`, { title: "No updates" }); return; }
    const go = await ask(`Fawn ${update.version} is available. You have ${update.currentVersion}.${update.body ? "\n\n" + update.body.slice(0, 600) : ""}`,
      { title: "Update Fawn?", kind: "info", okLabel: "Install and Restart", cancelLabel: "Later" });
    if (!go || !(await confirmQuit())) return;
    await tabs.persist();
    await update.downloadAndInstall();
    await relaunch();
  } catch (err) {
    console.warn("update check failed", err);
    if (manual) message(`Could not check for updates: ${err}`, { title: "Update check failed", kind: "error" });
  }
}
setTimeout(checkForUpdate, 4000);

tabs.init().then(() => {
  // Developer builds started with FAWN_SELFTEST run the chat end-to-end test (selftest.ts).
  if (import.meta.env.DEV) void import("./selftest").then((m) => m.run(tabs));
});
