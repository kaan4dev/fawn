import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { ask } from "@tauri-apps/plugin-dialog";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { settings, onSettings } from "./settings";
import { smartJoin, Row } from "./copy";
import { invoke, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type Kind = "shell" | "claude" | "codex";


export interface Workspace {
  id: number;
  name: string;
  root: string;
  /** MRU of this project's tabs, front = last used. */
  mru: Tab[];
  /** Folders open in the file tree. */
  expanded: Set<string>;
  /** Two terminals shown side by side (⌘D), left then right. */
  pair: [Tab, Tab] | null;
  /** Commands saved for this project, run with one click. */
  commands: string[];
}

export interface Tab {
  key: number;
  ptyId: number;
  ws: Workspace;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  serial: SerializeAddon;
  /** Last local web address this terminal printed (a dev server), for the web preview. */
  url: string | null;
  el: HTMLDivElement;
  cwd: string;
  fg: string;
  /** What is running right now, detected from the foreground process. */
  kind: Kind;
  /** What this tab was opened for (Claude/Codex button); survives the AI exiting. */
  launched: Kind | null;
  lastOutput: number;
  unseen: boolean;
  /** When the current burst of output started; used to tell "an agent finished". */
  burstStart: number;
  previewPath: string | null;
  /** Name the user gave the tab; null means "derive it". */
  name: string | null;
}

interface PtyInfo { id: number; cwd: string | null; fg: string | null; fg_path: string | null }

interface SavedTab { cwd: string; launched: Kind | null; previewPath?: string | null; name?: string | null }
interface Saved { active: number; ws: { name: string; root: string; active: number; tabs: SavedTab[]; expanded?: string[]; commands?: string[] }[] }

const THEME = {
  background: "#17181b",
  foreground: "#e7e5e1",
  cursor: "#e7e5e1",
  cursorAccent: "#17181b",
  selectionBackground: "#4a5170",
  black: "#2b2c31", brightBlack: "#6d6b67",
  red: "#e8776f", brightRed: "#f2958d",
  green: "#a9c98a", brightGreen: "#c0daa5",
  yellow: "#e6c07b", brightYellow: "#f0d39d",
  blue: "#8aa4e6", brightBlue: "#a9bcf0",
  magenta: "#c49bd8", brightMagenta: "#d6b6e6",
  cyan: "#82c5c2", brightCyan: "#a3d6d3",
  white: "#d3d0ca", brightWhite: "#f4f2ee",
}

const SHELLS = /^-?(zsh|bash|fish|sh|dash|tcsh|nu)$/;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'<>\x1b]*)?/g;
/** A path-looking token, optionally followed by :line[:col]. */
const FILE_PATH = /(?<![\w/~.-])((?:~|\.{1,2})?\/?[\w@+-][\w@.+\/-]*\.[A-Za-z0-9]{1,10}|(?:~|\.{1,2})?\/[\w@.+\/-]+)(?::(\d+))?(?::\d+)?/g;

/** Selected text with the smart-copy fixes applied. */
function smartSelection(term: Terminal): string {
  const pos = term.getSelectionPosition();
  if (!pos) return term.getSelection();
  const buf = term.buffer.active;
  const rows: Row[] = [];
  for (let y = pos.start.y; y <= pos.end.y; y++) {
    const line = buf.getLine(y);
    if (!line) continue;
    const from = y === pos.start.y ? pos.start.x : 0;
    const to = y === pos.end.y ? pos.end.x : term.cols;
    rows.push({ text: line.translateToString(false, from, to), wrapped: y > pos.start.y && line.isWrapped, full: line.translateToString(true).length });
  }
  return smartJoin(rows, term.cols);
}
const STORE = "fawn.state.v2";
export type LaunchMode = "new" | "continue" | "pick" | { session: string };
type Agent = "claude" | "codex";

/** Skip-permission flags, on by default; the choice is remembered per agent. */
const YOLO_FLAG: Record<Agent, string> = {
  claude: "--dangerously-skip-permissions",
  codex: "--dangerously-bypass-approvals-and-sandbox",
};
export function yolo(kind: Agent): boolean { return localStorage.getItem(`fawn.yolo.${kind}`) !== "off"; }
export function setYolo(kind: Agent, on: boolean) { localStorage.setItem(`fawn.yolo.${kind}`, on ? "on" : "off"); }

export function agentCommand(kind: Agent, mode: LaunchMode): string {
  // Session ids reach a shell, so they are checked against the id alphabet first.
  const base = typeof mode === "object"
    ? (/^[A-Za-z0-9_-]{1,80}$/.test(mode.session) ? (kind === "claude" ? `claude --resume ${mode.session}` : `codex resume ${mode.session}`) : kind)
    : kind === "claude"
      ? { new: "claude", continue: "claude --continue", pick: "claude --resume" }[mode]
      : { new: "codex", continue: "codex resume --last", pick: "codex resume" }[mode];
  return yolo(kind) ? `${base} ${YOLO_FLAG[kind]}` : base;
}

export function home(): string { return homeDir; }
let homeDir = "/";

export function tilde(p: string): string {
  return p === homeDir ? "~" : p.startsWith(homeDir + "/") ? "~" + p.slice(homeDir.length) : p;
}
const ICLOUD = "~/Library/Mobile Documents/com~apple~CloudDocs";
/** Path for display: ~ for home, "iCloud Drive" instead of its long real location. */
export function pretty(p: string): string {
  const t = tilde(p);
  return t === ICLOUD ? "iCloud Drive" : t.startsWith(ICLOUD + "/") ? "iCloud Drive" + t.slice(ICLOUD.length) : t;
}
export function basename(p: string): string { return p === "/" ? "/" : p.split("/").filter(Boolean).pop() ?? p; }

function kindOf(info: PtyInfo): Kind {
  const path = (info.fg_path ?? "").toLowerCase();
  const name = (info.fg ?? "").toLowerCase();
  if (path.includes("/claude/") || path.endsWith("/claude") || name === "claude") return "claude";
  if (path.includes("codex") || name === "codex") return "codex";
  return "shell";
}

export function quotePath(p: string): string {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : "'" + p.replace(/'/g, "'\\''") + "'";
}

export class Tabs {
  tabs: Tab[] = [];
  workspaces: Workspace[] = [];
  active: Tab | null = null;
  activeWs!: Workspace;
  private nextKey = 1;
  private nextWs = 1;
  private cycling: { list: Tab[]; i: number } | null = null;
  onChange: () => void = () => {};
  /** Fired when the active tab changes, so the explorer/preview can swap state. */
  onSwitch: (t: Tab) => void = () => {};
  /** An agent produced output for a while and then went quiet: it is done or waiting. */
  onFinished: (t: Tab) => void = () => {};

  constructor(private host: HTMLElement) {
    onSettings(() => this.applySettings());
  }

  async init() {
    homeDir = await invoke<string>("home_dir");
    await invoke("pty_kill_all"); // a webview reload must not leave orphaned shells behind
    await listen<number>("pty-exit", (e) => {
      const t = this.tabs.find((x) => x.ptyId === e.payload);
      if (t) this.close(t);
    });
    new ResizeObserver(() => this.fitSoon()).observe(this.host);
    setInterval(() => this.poll(), 1000);

    let saved: Saved | null = null;
    try { saved = JSON.parse(localStorage.getItem(STORE) ?? "null"); } catch { /* ignore */ }
    let restore = settings.restoreSession === "always";
    if (saved?.ws?.length && settings.restoreSession === "ask") {
      const terms = saved.ws.reduce((n, w) => n + w.tabs.length, 0);
      const agents = saved.ws.reduce((n, w) => n + w.tabs.filter((t) => t.launched === "claude" || t.launched === "codex").length, 0);
      restore = await ask(
        `${saved.ws.length} project${saved.ws.length === 1 ? "" : "s"} and ${terms} terminal${terms === 1 ? "" : "s"}${agents ? `, ${agents} with Claude or Codex continuing their conversation` : ""}, with the files you had open.`,
        { title: "Restore your last session?", kind: "info", okLabel: "Restore", cancelLabel: "Start Fresh" });
    }
    if (saved?.ws?.length && !restore) {
      // Start fresh but keep the projects: one plain terminal in the project you were in.
      for (const s of saved.ws) { s.tabs = []; }
    }
    if (restore) {
      try {
        const history: Record<string, string[]> = JSON.parse((await invoke<string>("read_state", { name: "scrollback" })) || "{}");
        this.history = history;
      } catch { /* no saved scrollback */ }
    }
    if (saved?.ws?.length) {
      for (const [wi, s] of saved.ws.entries()) {
        this.pendingHistory = [...(this.history[String(wi)] ?? [])];
        const ws = this.addWorkspace(s.name === "Genel" ? "Home" : s.name, s.root, false);
        ws.expanded = new Set(s.expanded ?? []);
        ws.commands = s.commands ?? [];
        for (const st of s.tabs) {
          const t = await this.open(st.cwd, st.launched, false, ws, "continue");
          t.previewPath = st.previewPath ?? null;
          t.name = st.name ?? null;
        }
        // Put the saved "last used" tab of each project back in front of its MRU.
        const order = this.wsTabs(ws);
        const last = order[s.active] ?? order[0];
        if (last) ws.mru = [last, ...order.filter((t) => t !== last)];
      }
      this.pendingHistory = [];
      this.switchWs(this.workspaces[saved.active] ?? this.workspaces[0]);
      // The first restored tab was activated before its saved preview was applied.
      if (this.active) this.onSwitch(this.active);
    } else {
      const ws = this.addWorkspace("Home", homeDir, false);
      await this.open(homeDir, null, true, ws);
    }
  }

  private history: Record<string, string[]> = {};
  private pendingHistory: string[] = [];

  /** Save terminal scrollback (last lines of each terminal) for the next launch. */
  async persist() {
    this.save();
    const out: Record<string, string[]> = {};
    this.workspaces.forEach((ws, wi) => {
      out[String(wi)] = this.wsTabs(ws).map((t) => {
        try { return t.serial.serialize({ scrollback: 2000, excludeAltBuffer: true, excludeModes: true }); }
        catch { return ""; }
      });
    });
    await invoke("write_state", { name: "scrollback", text: JSON.stringify(out) }).catch(() => {});
  }

  // ---------- projects ----------

  addWorkspace(name: string, root: string, switchTo = true): Workspace {
    const ws: Workspace = { id: this.nextWs++, name, root, mru: [], expanded: new Set(), pair: null, commands: [] };
    this.workspaces.push(ws);
    if (!this.activeWs) this.activeWs = ws;
    if (switchTo) this.switchWs(ws);
    return ws;
  }

  wsTabs(ws: Workspace = this.activeWs): Tab[] { return this.tabs.filter((t) => t.ws === ws); }

  switchWs(ws: Workspace) {
    this.activeWs = ws;
    const t = ws.mru[0] ?? this.wsTabs(ws)[0];
    if (t) this.activate(t);
    else this.open(ws.root, null, true, ws);
    this.save();
  }

  closeWs(ws: Workspace) {
    for (const t of this.wsTabs(ws)) this.dispose(t);
    this.workspaces = this.workspaces.filter((w) => w !== ws);
    if (!this.workspaces.length) this.addWorkspace("Home", homeDir, false);
    if (this.activeWs === ws || !this.workspaces.includes(this.activeWs)) {
      this.active = null;
      this.switchWs(this.workspaces[0]);
    }
    this.save();
    this.onChange();
  }

  renameWs(ws: Workspace, name: string) { ws.name = name.trim() || ws.name; this.save(); this.onChange(); }

  // ---------- tabs ----------

  async open(cwd?: string, launch: Kind | null = null, focus = true, ws: Workspace = this.activeWs, mode: LaunchMode = "new"): Promise<Tab> {
    const el = document.createElement("div");
    el.className = "term";
    this.host.appendChild(el);

    const term = new Terminal({
      fontFamily: '"SF Mono", Menlo, Monaco, monospace',
      fontSize: settings.fontSize,
      lineHeight: 1.2,
      letterSpacing: 0,
      cursorBlink: settings.cursorBlink,
      cursorStyle: settings.cursorStyle,
      cursorWidth: 2,
      scrollback: settings.scrollback,
      allowProposedApi: true,
      macOptionIsMeta: false, // Turkish layout needs ⌥ for @, [, ], {, }, |
      macOptionClickForcesSelection: true,
      theme: THEME,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    const serial = new SerializeAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(serial);
    search.onDidChangeResults(({ resultIndex, resultCount }) => this.onSearchResults(tab, resultIndex, resultCount));
    term.open(el);
    fit.fit();

    const dir = cwd ?? (this.active?.ws === ws ? this.active.cwd : ws.root);
    const tab: Tab = {
      key: this.nextKey++, ptyId: -1, ws, term, fit, search, serial, url: null, el,
      cwd: dir, fg: "", kind: "shell",
      launched: launch, lastOutput: 0, unseen: false, burstStart: 0,
      previewPath: null, name: null,
    };

    if (this.pendingHistory.length) {
      const past = this.pendingHistory.shift();
      if (past) term.write(past + "\r\n\x1b[2m── restored from your last session ──\x1b[0m\r\n");
    }
    const chan = new Channel<string>();
    chan.onmessage = (data) => {
      term.write(data);
      const now = performance.now();
      if (now - tab.lastOutput > 1500) tab.burstStart = now;
      tab.lastOutput = now;
      if (tab !== this.active) tab.unseen = true;
      const m = data.match(LOCAL_URL);
      if (m) { const u = m[m.length - 1].replace(/[).,;]+$/, "").replace("0.0.0.0", "localhost"); if (u !== tab.url) { tab.url = u; this.onChange(); } }
    };
    tab.ptyId = await invoke<number>("pty_spawn", { cols: term.cols, rows: term.rows, cwd: tab.cwd, shell: settings.shell || null, onData: chan });

    term.onData((d) => invoke("pty_write", { id: tab.ptyId, data: d }));
    term.onResize(({ cols, rows }) => invoke("pty_resize", { id: tab.ptyId, cols, rows }));
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (isAppShortcut(e)) return false;
      // macOS text editing keys, the way Terminal and iTerm map them for shells and TUIs.
      const seq = macEditKey(e);
      if (seq) { invoke("pty_write", { id: tab.ptyId, data: seq }); e.preventDefault(); return false; }
      return true;
    });
    el.addEventListener("mousedown", () => { if (this.active !== tab) this.activate(tab); });
    this.wireTerminal(tab);

    this.tabs.push(tab);
    ws.mru.push(tab);
    if (launch && launch !== "shell") {
      // Typed into the shell (not exec'd) so the tab drops back to a prompt when the AI exits.
      invoke("pty_write", { id: tab.ptyId, data: agentCommand(launch, mode) + "\r" });
    }
    if (focus || !this.active) this.activate(tab);
    this.save();
    return tab;
  }

  activate(tab: Tab, touchMru = true) {
    const switched = this.active !== tab;
    this.active = tab;
    this.activeWs = tab.ws;
    tab.unseen = false;
    if (touchMru) tab.ws.mru = [tab, ...tab.ws.mru.filter((t) => t !== tab)];
    this.layout();
    tab.term.focus();
    if (switched) this.onSwitch(tab);
    this.onChange();
  }

  /** Links, file paths, smart copy: everything that makes terminal text actionable. */
  private wireTerminal(tab: Tab) {
    const { term, el } = tab;
    // URLs: ⌘-click. Local dev servers open in the preview, everything else in the browser.
    term.loadAddon(new WebLinksAddon((e, uri) => { if (e.metaKey) this.onLink(uri, e.altKey); }));
    // File paths like src/app.ts:42 — ⌘-click previews the file at that line.
    term.registerLinkProvider({
      provideLinks: async (y, done) => {
        const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const found: { text: string; x: number; path: string; line: number }[] = [];
        for (const m of line.matchAll(FILE_PATH)) {
          const raw = m[1];
          if (/^https?:/.test(raw) || !/[./]/.test(raw)) continue;
          const abs = raw.startsWith("/") ? raw : raw.startsWith("~/") ? homeDir + raw.slice(1) : `${tab.cwd}/${raw.replace(/^\.\//, "")}`;
          found.push({ text: m[0], x: m.index!, path: abs, line: Number(m[2] ?? 0) });
        }
        if (!found.length) return done(undefined);
        const exists = await invoke<boolean[]>("paths_exist", { paths: found.map((f) => f.path) });
        done(found.filter((_, i) => exists[i]).map((f) => ({
          text: f.text,
          range: { start: { x: f.x + 1, y }, end: { x: f.x + f.text.length, y } },
          decorations: { pointerCursor: true, underline: true },
          activate: (e: MouseEvent) => { if (e.metaKey) this.onFileLink(f.path, f.line); },
        })));
      },
    });
    // Copy: rebuild hard-wrapped lines and drop the UI's margin (see copy.ts).
    el.addEventListener("copy", (e) => {
      if (!term.hasSelection()) return;
      const text = settings.smartCopy && !this.rawCopy ? smartSelection(term) : term.getSelection();
      this.rawCopy = false;
      e.clipboardData?.setData("text/plain", text);
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    term.onSelectionChange(() => {
      if (settings.copyOnSelect && term.hasSelection()) navigator.clipboard.writeText(settings.smartCopy ? smartSelection(term) : term.getSelection());
    });
  }
  /** Set by ⌘⇧C: copy exactly what is on screen once. */
  rawCopy = false;
  onLink: (url: string, external: boolean) => void = () => {};
  onSearchResults: (t: Tab, index: number, count: number) => void = () => {};
  onFileLink: (path: string, line: number) => void = () => {};

  applySettings() {
    for (const t of this.tabs) {
      t.term.options.fontSize = settings.fontSize;
      t.term.options.cursorStyle = settings.cursorStyle;
      t.term.options.cursorBlink = settings.cursorBlink;
      t.term.options.scrollback = settings.scrollback;
    }
    this.layout();
  }

  /** Which terminals are on screen: the active one, or the split pair it belongs to. */
  visible(): Tab[] {
    const a = this.active;
    if (!a) return [];
    const p = a.ws.pair;
    return p && p.includes(a) ? p : [a];
  }

  layout() {
    const shown = this.visible();
    for (const t of this.tabs) {
      const i = shown.indexOf(t);
      t.el.classList.toggle("active", i >= 0);
      t.el.classList.toggle("left", shown.length === 2 && i === 0);
      t.el.classList.toggle("right", shown.length === 2 && i === 1);
      t.el.classList.toggle("focused", shown.length === 2 && t === this.active);
    }
    this.host.classList.toggle("split", shown.length === 2);
    for (const t of shown) t.fit.fit();
  }

  /** ⌘D: show the active terminal next to its counterpart (Claude next to Codex, else the last used). */
  async split() {
    const a = this.active;
    if (!a) return;
    const ws = a.ws;
    if (ws.pair?.includes(a)) return;
    const k = this.effectiveKind(a);
    const other: Kind | null = k === "claude" ? "codex" : k === "codex" ? "claude" : null;
    let partner = other ? ws.mru.find((t) => t !== a && this.effectiveKind(t) === other) : undefined;
    partner ??= ws.mru.find((t) => t !== a);
    partner ??= await this.open(a.cwd, null, false, ws);
    ws.pair = [a, partner];
    this.activate(a);
  }

  unsplit() {
    const a = this.active;
    if (!a?.ws.pair) return;
    a.ws.pair = null;
    this.layout();
    a.term.focus();
  }

  /** Type a prompt into an agent as a paste, then press Enter. */
  private sendPrompt(t: Tab, text: string) {
    invoke("pty_write", { id: t.ptyId, data: "\x1b[200~" + text + "\x1b[201~" });
    setTimeout(() => invoke("pty_write", { id: t.ptyId, data: "\r" }), 120);
  }

  /** Wait until a freshly started agent is up and has drawn its screen. */
  private async ready(t: Tab, kind: Kind) {
    const until = performance.now() + 25000;
    while (performance.now() < until && this.tabs.includes(t)) {
      if (t.kind === kind && performance.now() - t.lastOutput > 1200) return true;
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  /** ⌘⇧Enter: the same prompt to Claude and Codex of this project, shown side by side. */
  async askBoth(text: string) {
    const ws = this.activeWs;
    const pick = async (kind: Kind) => {
      const t = ws.mru.find((x) => this.effectiveKind(x) === kind);
      if (t && t.kind === kind) return t;
      const fresh = t ?? await this.open(this.active?.cwd ?? ws.root, kind, false, ws);
      if (t) invoke("pty_write", { id: t.ptyId, data: agentCommand(kind as Agent, "continue") + "\r" });
      await this.ready(fresh, kind);
      return fresh;
    };
    const [c, x] = await Promise.all([pick("claude"), pick("codex")]);
    ws.pair = [c, x];
    this.activate(c);
    this.sendPrompt(c, text);
    this.sendPrompt(x, text);
  }

  /** Run a saved command in a new terminal named after it. */
  async run(cmd: string, ws: Workspace = this.activeWs) {
    const t = await this.open(ws.root, null, true, ws);
    t.name = cmd.length > 28 ? cmd.slice(0, 27) + "…" : cmd;
    invoke("pty_write", { id: t.ptyId, data: cmd + "\r" });
    this.save();
    this.onChange();
  }

  saveCommand(cmd: string, ws: Workspace = this.activeWs) {
    cmd = cmd.trim();
    if (!cmd || ws.commands.includes(cmd)) return;
    ws.commands.push(cmd);
    this.save();
    this.onChange();
  }

  removeCommand(cmd: string, ws: Workspace = this.activeWs) {
    ws.commands = ws.commands.filter((c) => c !== cmd);
    this.save();
    this.onChange();
  }

  private dispose(tab: Tab) {
    invoke("pty_kill", { id: tab.ptyId });
    tab.term.dispose();
    tab.el.remove();
    this.tabs = this.tabs.filter((t) => t !== tab);
    tab.ws.mru = tab.ws.mru.filter((t) => t !== tab);
    if (tab.ws.pair?.includes(tab)) tab.ws.pair = null;
  }

  close(tab: Tab) {
    if (!this.tabs.includes(tab)) return;
    const ws = tab.ws;
    this.closed.push({ cwd: tab.cwd, launched: tab.launched, name: tab.name, ws });
    if (this.closed.length > 20) this.closed.shift();
    const idx = this.wsTabs(ws).indexOf(tab);
    this.dispose(tab);
    if (this.active === tab) {
      this.active = null;
      const rest = this.wsTabs(ws);
      const next = ws.mru[0] ?? rest[Math.min(idx, rest.length - 1)];
      if (next) this.activate(next); else this.open(ws.root, null, true, ws);
    }
    this.save();
    this.onChange();
  }

  private closed: { cwd: string; launched: Kind | null; name: string | null; ws: Workspace }[] = [];

  /** ⌘⇧T. AI tabs come back with their last conversation. */
  async reopen() {
    let c = this.closed.pop();
    while (c && !this.workspaces.includes(c.ws)) c = this.closed.pop();
    if (!c) return;
    const t = await this.open(c.cwd, c.launched, true, c.ws, "continue");
    t.name = c.name;
    this.save();
    this.onChange();
  }

  /** Is something other than the shell running (an agent, a server, an editor)? */
  isBusy(t: Tab): boolean { return !!t.fg && !SHELLS.test(t.fg); }

  closeOthers(keep: Tab) { for (const t of this.wsTabs(keep.ws)) if (t !== keep) this.close(t); }

  async duplicate(t: Tab) {
    const d = await this.open(t.cwd, null, true, t.ws);
    d.previewPath = t.previewPath;
    this.onSwitch(d);
  }

  renameTab(t: Tab, name: string) { t.name = name.trim() || null; this.save(); this.onChange(); }

  /** Reorder inside a project: put `t` before `target` (or after it). */
  move(t: Tab, target: Tab, after: boolean) {
    if (t === target || t.ws !== target.ws) return;
    this.tabs = this.tabs.filter((x) => x !== t);
    const i = this.tabs.indexOf(target) + (after ? 1 : 0);
    this.tabs.splice(i, 0, t);
    this.save();
    this.onChange();
  }

  moveToWs(t: Tab, ws: Workspace) {
    if (t.ws === ws) return;
    const from = t.ws;
    if (from.pair?.includes(t)) from.pair = null;
    from.mru = from.mru.filter((x) => x !== t);
    t.ws = ws;
    ws.mru.unshift(t);
    this.tabs = [...this.tabs.filter((x) => x !== t), t];
    if (!this.wsTabs(from).length) this.open(from.root, null, false, from);
    this.activate(t);
    this.save();
  }

  byIndex(n: number) { const t = this.wsTabs()[n]; if (t) this.activate(t); }
  wsByIndex(n: number) { const w = this.workspaces[n]; if (w) this.switchWs(w); }

  stepWs(d: number) {
    const n = this.workspaces.length;
    if (n < 2) return;
    this.switchWs(this.workspaces[(this.workspaces.indexOf(this.activeWs) + d + n) % n]);
  }

  moveWs(w: Workspace, target: Workspace, after: boolean) {
    if (w === target) return;
    this.workspaces = this.workspaces.filter((x) => x !== w);
    this.workspaces.splice(this.workspaces.indexOf(target) + (after ? 1 : 0), 0, w);
    this.save();
    this.onChange();
  }

  step(d: number) {
    const list = this.wsTabs();
    if (!this.active || list.length < 2) return;
    const i = list.indexOf(this.active);
    this.activate(list[(i + d + list.length) % list.length]);
  }

  /** VS Code style ⌃Tab: walk this project's MRU while ⌃ is held, commit on release. */
  cycle(back: boolean) {
    const ws = this.activeWs;
    if (ws.mru.length < 2) return;
    if (!this.cycling) this.cycling = { list: [...ws.mru], i: 0 };
    const c = this.cycling;
    c.i = (c.i + (back ? -1 : 1) + c.list.length) % c.list.length;
    this.activate(c.list[c.i], false);
  }
  endCycle() {
    if (!this.cycling) return;
    this.cycling = null;
    const a = this.active;
    if (a) a.ws.mru = [a, ...a.ws.mru.filter((t) => t !== a)];
  }

  effectiveKind(t: Tab): Kind { return t.kind !== "shell" ? t.kind : t.launched ?? "shell"; }

  /** Jump to this project's most recent `kind` tab (same folder preferred); open one if none. */
  async goAI(kind: Kind, forceNew = false, ws: Workspace = this.activeWs, mode: LaunchMode = "new") {
    const cwd = this.active?.ws === ws ? this.active.cwd : ws.root;
    if (!forceNew) {
      const cands = ws.mru.filter((t) => this.effectiveKind(t) === kind && t !== this.active);
      const hit = cands.find((t) => t.cwd === cwd) ?? cands[0];
      if (hit) return this.activate(hit);
      if (this.active && this.effectiveKind(this.active) === kind) return;
    }
    await this.open(cwd, kind, true, ws, mode);
  }

  /** State of one agent inside a project, for the marks next to its name. */
  agentState(ws: Workspace, kind: Kind): { has: boolean; active: boolean; status: "busy" | "ready" | "" } {
    const list = this.wsTabs(ws).filter((t) => this.effectiveKind(t) === kind);
    const st = list.map((t) => this.status(t));
    return {
      has: list.length > 0,
      active: !!this.active && list.includes(this.active),
      status: st.includes("busy") ? "busy" : st.includes("ready") ? "ready" : "",
    };
  }

  /** ⌘J: Claude ↔ Codex inside the current project. From a shell → whichever AI was used last. */
  toggleAI() {
    const cur = this.active ? this.effectiveKind(this.active) : "shell";
    let target: Kind;
    if (cur === "claude") target = "codex";
    else if (cur === "codex") target = "claude";
    else target = this.activeWs.mru.map((t) => this.effectiveKind(t)).find((k) => k !== "shell") ?? "claude";
    this.goAI(target);
  }

  insert(text: string) {
    if (!this.active) return;
    invoke("pty_write", { id: this.active.ptyId, data: text });
    this.active.term.focus();
  }

  title(t: Tab): string {
    if (t.name) return t.name;
    const k = this.effectiveKind(t);
    if (k === "claude") return "Claude";
    if (k === "codex") return "Codex";
    if (t.fg && !SHELLS.test(t.fg)) return t.fg;
    return basename(t.cwd);
  }

  status(t: Tab): "busy" | "ready" | "" {
    const quiet = performance.now() - t.lastOutput > 1500;
    if (!quiet && t !== this.active && this.effectiveKind(t) !== "shell") return "busy";
    if (t.unseen && quiet && t !== this.active) return "ready";
    return "";
  }

  /** Strongest status among a project's tabs, for the project list. */
  wsStatus(ws: Workspace): "busy" | "ready" | "" {
    const s = this.wsTabs(ws).map((t) => this.status(t));
    return s.includes("busy") ? "busy" : s.includes("ready") ? "ready" : "";
  }

  private async poll() {
    const infos = await invoke<PtyInfo[]>("pty_info");
    let changed = false;
    for (const info of infos) {
      const t = this.tabs.find((x) => x.ptyId === info.id);
      if (!t) continue;
      const kind = kindOf(info);
      const cwd = info.cwd ?? t.cwd;
      const fg = info.fg ?? "";
      if (cwd !== t.cwd || (kind !== "shell" && t.launched !== kind)) changed = true;
      if (kind !== "shell") t.launched = kind; // `claude` typed by hand also makes it a Claude tab
      t.kind = kind; t.cwd = cwd; t.fg = fg;
    }
    // An agent that talked for a while (>4 s) and has now been quiet for 3 s is done or waiting for you.
    const now = performance.now();
    for (const t of this.tabs) {
      if (!t.burstStart || this.effectiveKind(t) === "shell") continue;
      const quiet = now - t.lastOutput;
      if (quiet > 3000) {
        if (t.lastOutput - t.burstStart > 4000) this.onFinished(t);
        t.burstStart = 0;
      }
    }
    if (changed) this.save();
    this.onChange(); // also refreshes busy/ready dots
  }

  private fitTimer = 0;
  private fitSoon() {
    clearTimeout(this.fitTimer);
    this.fitTimer = window.setTimeout(() => this.visible().forEach((t) => t.fit.fit()), 40);
  }

  save() {
    if (!this.workspaces.length) return;
    const data: Saved = {
      active: Math.max(0, this.workspaces.indexOf(this.activeWs)),
      ws: this.workspaces.map((ws) => {
        const list = this.wsTabs(ws);
        return {
          name: ws.name, root: ws.root,
          active: Math.max(0, list.indexOf(ws.mru[0])),
          tabs: list.map((t) => ({ cwd: t.cwd, launched: t.launched, previewPath: t.previewPath, name: t.name })),
          expanded: [...ws.expanded],
          commands: ws.commands,
        };
      }),
    };
    localStorage.setItem(STORE, JSON.stringify(data));
  }
}

/**
 * ⌘⌫ deletes the whole line, ⌥⌫ the previous word, ⌘←/⌘→ go to the start or end of the
 * line and ⌥←/⌥→ move by word. Returns the bytes to send, or null for any other key.
 */
export function macEditKey(e: Pick<KeyboardEvent, "key" | "metaKey" | "altKey" | "ctrlKey" | "shiftKey">): string | null {
  if (e.ctrlKey || e.shiftKey) return null;
  if (e.metaKey && !e.altKey) {
    if (e.key === "Backspace") return "\x15";       // Ctrl-U: kill the line
    if (e.key === "ArrowLeft") return "\x01";       // Ctrl-A: start of line
    if (e.key === "ArrowRight") return "\x05";      // Ctrl-E: end of line
  }
  if (e.altKey && !e.metaKey) {
    if (e.key === "Backspace") return "\x17";       // Ctrl-W: previous word
    if (e.key === "ArrowLeft") return "\x1bb";      // Esc-b: word back
    if (e.key === "ArrowRight") return "\x1bf";     // Esc-f: word forward
  }
  return null;
}

/** Shortcuts the app owns; xterm must not swallow them. */
export function isAppShortcut(e: KeyboardEvent): boolean {
  if (e.metaKey && ["=", "+", "-", "0", ","].includes(e.key)) return true; // zoom, settings
  if (e.metaKey && e.shiftKey && ["c", "n", "m"].includes(e.key.toLowerCase())) return true; // raw copy, notes, wide preview
  // ⌘F belongs to the terminal only while a terminal has focus (the preview has its own search).
  if (e.metaKey && e.key.toLowerCase() === "f") return !!(e.target as HTMLElement | null)?.closest?.(".term");
  if (e.ctrlKey && e.key === "Tab") return true;
  if (e.ctrlKey && !e.metaKey && /^Digit[1-9]$/.test(e.code)) return true; // ⌃1–9: projects
  if (!e.metaKey) return false;
  const k = e.key.toLowerCase();
  if (e.key === "Enter" && e.shiftKey) return true; // ⌘⇧Enter: ask both agents
  return ["t", "w", "j", "p", "b", "k", "d", "o", "[", "]", "{", "}"].includes(k) || /^Digit[1-9]$/.test(e.code);
}
