import { Terminal, type IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { ask } from "@tauri-apps/plugin-dialog";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { settings, onSettings, update as updateSettings } from "./settings";
import { smartJoin, Row } from "./copy";
import { invoke, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { findPaths } from "./pathlib";
import { questionOf, screenAsk, screenMenu, screenPanel } from "./reply";
import type { ChatView } from "./chat";
import { due, nextAt, type Scheduled } from "./schedulelib";

export type Kind = "shell" | "claude" | "codex";


/** One queued task. Times are ms since the epoch; 0 means "not known" (queues from before 0.11). */
export interface Task {
  text: string; added: number; sent?: number; finished?: number;
  /** The agent's final message, and the question it ended on (if any). */
  result?: string; asked?: string;
  /** Put in the queue by a schedule: the time it was meant for. */
  scheduled?: number;
}
/**
 * Text that is typed into a terminal as a prompt must not carry control characters: an ESC
 * could end the bracketed paste early ("\x1b[201~") and turn the rest into keystrokes.
 * Tabs and line breaks stay.
 */
export const plainText = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
export const newTasks = (texts: string[]): Task[] => texts.map((text) => ({ text: plainText(text), added: Date.now() }));

export interface Queue {
  items: Task[];
  /** Tasks finished; `items[done]` is the current or next one. */
  done: number;
  running: boolean;
  /** When `items[done]` was typed into the terminal (ms since epoch); unset until it is. */
  sentAt?: number;
  /** Started from the phone: paused when phone control turns off. */
  fromPhone?: boolean;
  /** A scheduled task started a paused queue: pause again once `done` reaches this, so the other tasks still wait for you. */
  pauseAt?: number;
}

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
  /** Database connections of the data panel (passwords are in the Keychain, never here). */
  connections: Connection[];
  /** What is open in the preview's tabs (file paths, or panel keys like "notes:…"), oldest first. */
  open: string[];
  /** The project's light (hue 0–359); null: derived from its name. */
  hue: number | null;
  /** Its mark: null (chosen from the name), "letter", "builtin:<id>" or "file:<path>". */
  icon: string | null;
}

export interface Connection {
  name: string;
  kind: "clickhouse" | "postgres";
  url?: string;                 // ClickHouse HTTP address
  host?: string; port?: number; // PostgreSQL
  database?: string;
  user: string;
  secret?: string;              // Keychain item holding the password
  tls?: boolean;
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
  /** Wall-clock start of that burst, to find the files the run touched. */
  burstWall: number;
  /** Files the agent's last run changed. */
  lastRun: { at: number; files: string[] } | null;
  /** What the agent is waiting for you to answer ("" when nothing): its question, or a permission prompt. */
  asking: string;
  /** Where `asking` came from: a menu on its screen (gone when the menu goes) or its last reply (gone when you answer). */
  askFrom: "" | "screen" | "reply";
  /** Prompts sent one after another, each when the agent finishes the previous one. */
  queue: Queue | null;
  /** Tasks with a time: each joins the queue and goes out when its time comes. */
  schedule: Scheduled[];
  previewPath: string | null;
  /** Name the user gave the tab; null means "derive it". */
  name: string | null;
  /** The shell command running now (zsh tells Fawn, see venv.rs), and where its output starts. */
  running: { cmd: string; marker: IMarker; at: number } | null;
  /** The last command, if it failed: offered to the agent. Cleared when the next one starts. */
  failed: Failure | null;
  /** Claude tabs can show the conversation as a chat instead of the terminal (chat.ts). */
  view: "terminal" | "chat";
  chat: ChatView | null;
  /** Process id of what runs in the foreground (Claude's, to find its session). */
  fgPid: number | null;
  /** The Claude conversation this terminal is in, so a restart resumes exactly this one. */
  session: string | null;
  /** When Fawn last typed a command starting Claude or Codex here (performance.now()). */
  agentStartedAt: number;
}

export interface Failure { cmd: string; status: number; cwd: string; output: string; at: number; ms: number }

/** Commands whose non-zero exit is an answer, not an error, and programs you leave yourself. */
export const NOT_ERRORS = /^(\s*(sudo|time|noglob|nocorrect)\s+)*(claude|codex|grep|egrep|rg|ag|diff|cmp|test|\[|\[\[|which|type|command|whence|false|less|more|man|vi|vim|nvim|nano|top|htop|btop|ssh|mosh|exit|fg|git (diff|grep)|tig|lazygit|tmux|watch)(\s|$)|^\s*(python3?|ipython|node|psql|sqlite3|mysql|clickhouse(-client)?|irb)\s*$/;

/** What a command printed: from its first output line up to the cursor, wrapped lines joined. */
export function outputSince(term: Terminal, fromLine: number, maxLines = 120, maxChars = 12000): string {
  const b = term.buffer.active;
  const last = b.baseY + b.cursorY;
  const lines: string[] = [];
  for (let i = Math.max(0, fromLine); i <= last && i < b.length; i++) {
    const l = b.getLine(i);
    if (!l) continue;
    const text = l.translateToString(true);
    if (l.isWrapped && lines.length) lines[lines.length - 1] += text; else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let out = lines.slice(-maxLines).join("\n");
  if (out.length > maxChars) out = "…" + out.slice(-maxChars);
  return (lines.length > maxLines ? "…\n" : "") + out;
}

interface PtyInfo { id: number; cwd: string | null; fg: string | null; fg_path: string | null; fg_pid: number | null }

interface SavedTab { cwd: string; launched: Kind | null; previewPath?: string | null; name?: string | null; queue?: Queue | null; schedule?: Scheduled[]; view?: "chat"; session?: string | null }
interface Saved { active: number; ws: { name: string; root: string; active: number; tabs: SavedTab[]; expanded?: string[]; commands?: string[]; connections?: Connection[]; open?: string[]; hue?: number | null; icon?: string | null }[] }

const THEME = {
  // Transparent: the terminal sits on its sheet like everything else (Aurora).
  background: "#00000000",
  foreground: "#e3e7f0",
  cursor: "#7fe0c4",
  cursorAccent: "#141827",
  selectionBackground: "#3a4a78",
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

/** xterm's 256-colour palette with Fawn's own first 16 colours. */
const PALETTE: string[] = (() => {
  const base = [THEME.black, THEME.red, THEME.green, THEME.yellow, THEME.blue, THEME.magenta, THEME.cyan, THEME.white,
    THEME.brightBlack, THEME.brightRed, THEME.brightGreen, THEME.brightYellow, THEME.brightBlue, THEME.brightMagenta, THEME.brightCyan, THEME.brightWhite];
  const lv = [0, 95, 135, 175, 215, 255];
  const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < 216; i++) base.push(hex(lv[Math.floor(i / 36)], lv[Math.floor(i / 6) % 6], lv[i % 6]));
  for (let i = 0; i < 24; i++) { const v = 8 + i * 10; base.push(hex(v, v, v)); }
  return base;
})();

/** A run of same-styled text: [text, colour or "" for default, 1 if bold, 1 if dim]. */
export type Seg = [string, string, number, number];

/** The last `n` screen rows with their colours, for the phone. */
export function colorLines(term: Terminal, n: number): Seg[][] {
  const buf = term.buffer.active;
  const out: Seg[][] = [];
  const cell = buf.getNullCell();
  for (let y = Math.max(0, buf.length - n); y < buf.length; y++) {
    const line = buf.getLine(y);
    if (!line) continue;
    const segs: Seg[] = [];
    const width = line.translateToString(true).length;
    for (let x = 0; x < width; x++) {
      line.getCell(x, cell);
      if (cell.getWidth() === 0) continue;
      const ch = cell.getChars() || " ";
      const c = cell.getFgColor();
      const fg = cell.isFgRGB() ? "#" + c.toString(16).padStart(6, "0") : cell.isFgPalette() ? PALETTE[c] ?? "" : "";
      const bold = cell.isBold() ? 1 : 0, dim = cell.isDim() ? 1 : 0;
      const last = segs[segs.length - 1];
      if (last && last[1] === fg && last[2] === bold && last[3] === dim) last[0] += ch;
      else segs.push([ch, fg, bold, dim]);
    }
    out.push(segs);
  }
  while (out.length && !out[out.length - 1].some((s) => s[0].trim())) out.pop();
  return out;
}
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'<>\x1b]*)?/g;

/**
 * The logical line around screen row `row` (0-based): rows the terminal soft-wrapped, plus rows
 * an app hard-wrapped at the right edge (their left margin dropped). `range` maps text offsets
 * back to 1-based cell positions for xterm links.
 */
function logicalLine(term: Terminal, row: number) {
  const buf = term.buffer.active;
  const text = (r: number) => buf.getLine(r)?.translateToString(true) ?? "";
  const continues = (r: number) => !!buf.getLine(r)?.isWrapped || (r > 0 && text(r - 1).length >= term.cols - 2 && text(r).trim() !== "");
  let start = row;
  while (start > 0 && row - start < 12 && continues(start)) start--;
  let end = row;
  while (end - row < 12 && end + 1 < buf.length && continues(end + 1)) end++;
  const segs: { y: number; x0: number; off: number; len: number }[] = [];
  let out = "";
  for (let r = start; r <= end; r++) {
    let t = text(r);
    let x0 = 0;
    if (r > start && !buf.getLine(r)?.isWrapped) { x0 = t.length - t.trimStart().length; t = t.trimStart(); }
    segs.push({ y: r + 1, x0, off: out.length, len: t.length });
    out += t;
  }
  const at = (o: number, isEnd: boolean) => {
    for (const sg of segs) if (o >= sg.off && (o < sg.off + sg.len || (isEnd && o === sg.off + sg.len))) return { x: sg.x0 + (o - sg.off) + (isEnd ? 0 : 1), y: sg.y };
    return null;
  };
  return {
    text: out,
    range: (a: number, b: number) => { const s = at(a, false), e = at(b, true); return s && e ? { start: s, end: e } : null; },
  };
}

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

/** Settings file Claude starts with in Fawn (its status line saves plan usage, see usage.rs); "" for none. */
let usageSettings = "";
export function setUsageSettings(path: string | null) { usageSettings = path && path.startsWith("/") ? path : ""; }

export function agentCommand(kind: Agent, mode: LaunchMode): string {
  const base = agentCommandBase(kind, mode);
  return kind === "claude" && usageSettings ? `${base} --settings ${quotePath(usageSettings)}` : base;
}

function agentCommandBase(kind: Agent, mode: LaunchMode): string {
  // Session ids reach a shell, so they are checked against the id alphabet first.
  const base = typeof mode === "object"
    ? (/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(mode.session) ? (kind === "claude" ? `claude --resume ${mode.session}` : `codex resume ${mode.session}`) : kind)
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

/** The text a link covers on screen (it may wrap over several rows). */
function linkText(term: Terminal, r: { start: { x: number; y: number }; end: { x: number; y: number } }): string {
  let out = "";
  for (let y = r.start.y; y <= r.end.y; y++) {
    const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
    out += line.slice(y === r.start.y ? r.start.x - 1 : 0, y === r.end.y ? r.end.x : undefined);
  }
  return out;
}

export function quotePath(p: string): string {
  if (/^[\w@%+=:,./-]+$/.test(p)) return p;
  // A name with control characters (^C, Enter, ESC...) must not reach the terminal as raw
  // bytes, where they would act as keys: write them as $'…' escapes instead.
  if (/[\x00-\x1f\x7f-\x9f]/.test(p)) {
    return "$'" + [...p].map((ch) => {
      const c = ch.codePointAt(0)!;
      if (c < 0x20 || c === 0x7f) return "\\x" + c.toString(16).padStart(2, "0");
      if (c >= 0x80 && c <= 0x9f) return "\\u" + c.toString(16).padStart(4, "0");
      return ch === "'" || ch === "\\" ? "\\" + ch : ch;
    }).join("") + "'";
  }
  return "'" + p.replace(/'/g, "'\\''") + "'";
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
  /** An agent finished a run. `reply` is its final message when its transcript could be read. */
  onFinished: (t: Tab, files: string[], reply: string) => void = () => {};

  constructor(private host: HTMLElement) {
    onSettings(() => this.applySettings());
  }

  async init() {
    homeDir = await invoke<string>("home_dir");
    setUsageSettings(await invoke<string | null>("usage_settings").catch(() => null));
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
        ws.connections = s.connections ?? [];
        ws.open = (s.open ?? []).filter((k) => typeof k === "string" && !/^(notes:|todos:)/.test(k)).slice(-12);
        ws.hue = typeof s.hue === "number" && s.hue >= 0 && s.hue < 360 ? Math.round(s.hue) : null;
        ws.icon = typeof s.icon === "string" && /^(letter|builtin:\w+|file:\/.+)$/.test(s.icon) ? s.icon : null;
        // Each Claude terminal resumes its own conversation. Without a saved one (older saves) only
        // the first continues the latest; the rest start new, so two never share one conversation.
        const resumed = new Set<string>();
        let continued = false;
        for (const st of s.tabs) {
          let mode: LaunchMode = "continue";
          if (st.launched === "claude") {
            const id = st.session && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(st.session) && !resumed.has(st.session) ? st.session : null;
            if (id) { mode = { session: id }; resumed.add(id); }
            else if (continued || resumed.size) mode = "new";
            else continued = true;
          }
          const t = await this.open(st.cwd, st.launched, false, ws, mode);
          if (typeof mode === "object") t.session = mode.session;
          t.previewPath = st.previewPath && !/^(notes:|todos:)/.test(st.previewPath) ? st.previewPath : null;
          t.name = st.name ?? null;
          if (st.view === "chat") void this.setView(t, "chat");
          if (st.queue?.items?.length) {
            const items = (st.queue.items as (Task | string)[]).map((x) => typeof x === "string" ? { text: x, added: 0 } : x);
            t.queue = { ...st.queue, items, running: false }; // never auto-resume a queue
          }
          t.schedule = Array.isArray(st.schedule) ? st.schedule.filter((x) => x && typeof x.text === "string" && Number.isFinite(x.at)) : [];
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
    const ws: Workspace = { id: this.nextWs++, name, root, mru: [], expanded: new Set(), pair: null, commands: [], connections: [], open: [], hue: null, icon: null };
    this.workspaces.push(ws);
    if (!this.activeWs) this.activeWs = ws;
    if (switchTo) this.switchWs(ws);
    return ws;
  }

  wsTabs(ws: Workspace = this.activeWs): Tab[] { return this.tabs.filter((t) => t.ws === ws); }

  switchWs(ws: Workspace) {
    if (this.activeWs !== ws) this.onWsSwitch(ws);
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
      allowTransparency: true,
      macOptionIsMeta: false, // Turkish layout needs ⌥ for @, [, ], {, }, |
      macOptionClickForcesSelection: true,
      theme: THEME,
      // Hyperlinks the program prints itself (OSC 8; Claude Code links the files it writes).
      // Without this, xterm hands them to the system and a .md opens in whatever app owns it.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (e, uri, range) => {
          // Files may open with a plain click (a setting); web addresses always need ⌘.
          const web = /^https?:\/\//i.test(uri);
          if (!e.metaKey && (web || !settings.plainClickFiles)) return;
          if (web) {
            // A printed link can show one address and lead to another: ask unless it is local
            // or the text shown is the address itself.
            const shown = range ? linkText(term, range) : "";
            const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(uri);
            // Shown text that is itself an address on the same host ("github.com/x") is safe;
            // anything else ("README.md", "click here") asks first.
            const t = shown.trim();
            let same = false;
            try { same = /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/i.test(t) && new URL(/^https?:/i.test(t) ? t : "https://" + t).host === new URL(uri).host; } catch { same = false; }
            if (local || same) return this.onLink(uri, e.altKey);
            void ask(`The link “${shown.trim().slice(0, 80) || "this link"}” leads to:\n\n${uri.slice(0, 300)}`, { title: "Open this address?", okLabel: "Open", cancelLabel: "Cancel" })
              .then((ok) => { if (ok) this.onLink(uri, e.altKey); });
            return;
          }
          const m = uri.match(/^file:\/\/(?:localhost)?(\/[^#?]*)(?:#L?(\d+))?/i);
          if (m) { try { this.onFileLink(decodeURIComponent(m[1]), Number(m[2] ?? 0)); } catch { /* bad escape */ } return; }
          // Claude links file names to plain paths ("datahub-ops/notes.txt", "~/x.md", "/abs:12"):
          // resolve them like any path printed in the terminal.
          if (!/^[a-z][\w+.-]*:/i.test(uri)) void this.openLinkedPath(tab, uri);
        },
      },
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
      launched: launch, lastOutput: 0, unseen: false, burstStart: 0, burstWall: 0, lastRun: null, asking: "", askFrom: "", queue: null, schedule: [],
      previewPath: null, name: null, running: null, failed: null, view: "terminal", chat: null, fgPid: null, session: null, agentStartedAt: 0,
    };
    // zsh marks each command: "C;<command>" when it starts, "D;<exit status>" when it ends.
    term.parser.registerOscHandler(6973, (data) => { this.mark(tab, data); return true; });

    if (this.pendingHistory.length) {
      const past = this.pendingHistory.shift();
      if (past) term.write(past + "\r\n\x1b[2m── restored from your last session ──\x1b[0m\r\n");
    }
    const chan = new Channel<string>();
    chan.onmessage = (data) => {
      term.write(data);
      const now = performance.now();
      if (now - tab.lastOutput > 1500) { tab.burstStart = now; tab.burstWall = Date.now(); }
      tab.lastOutput = now;
      if (tab !== this.active) tab.unseen = true;
      const m = data.match(LOCAL_URL);
      if (m) { const u = m[m.length - 1].replace(/[).,;]+$/, "").replace("0.0.0.0", "localhost"); if (u !== tab.url) { tab.url = u; this.onChange(); } }
    };
    const venv = settings.autoVenv ? await this.venvAllowed(tab.cwd, ws) : null;
    tab.ptyId = await invoke<number>("pty_spawn", {
      opts: { cols: term.cols, rows: term.rows, cwd: tab.cwd, shell: settings.shell || null, projectRoot: ws.root, venv, catchOpen: settings.catchOpen },
      onData: chan,
    });

    term.onData((d) => { this.answered(tab); invoke("pty_write", { id: tab.ptyId, data: d }); });
    term.onResize(({ cols, rows }) => invoke("pty_resize", { id: tab.ptyId, cols, rows }));
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (isAppShortcut(e)) return false;
      // ⌘C / ⌘V / ⌘A handled here, so macOS never plays its "nothing handled this key" sound.
      if (e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey) {
        const k = e.key.toLowerCase();
        if (k === "c") { e.preventDefault(); this.copy(tab, false); return false; }
        if (k === "v") { e.preventDefault(); void this.pasteInto(tab); return false; }
        if (k === "a") { e.preventDefault(); term.selectAll(); return false; }
      }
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
      tab.agentStartedAt = performance.now();
      invoke("pty_write", { id: tab.ptyId, data: agentCommand(launch, mode) + "\r" });
    }
    if (launch === "claude" && localStorage.getItem("fawn.claudeView") === "chat") void this.setView(tab, "chat");
    if (focus || !this.active) this.activate(tab);
    this.save();
    return tab;
  }

  /** Show a Claude tab as a chat or as its terminal. Both views drive the same running Claude. */
  async setView(t: Tab, view: "terminal" | "chat", remember = false) {
    const agent: "claude" | "codex" = t.launched === "codex" || t.kind === "codex" ? "codex" : "claude";
    if (view === "chat" && t.launched !== "claude" && t.kind !== "claude" && agent !== "codex") return;
    if (remember) localStorage.setItem("fawn.claudeView", view);
    if (view === "chat" && !t.chat) {
      const { ChatView } = await import("./chat");
      if (!this.tabs.includes(t)) return;
      // Two quick calls both waited for the import: the first one builds the view.
      if (!t.chat) t.chat = new ChatView({
        agent: () => agent,
        running: () => t.kind === agent,
        pid: () => (t.kind === agent ? t.fgPid : null),
        cwd: () => t.cwd,
        root: () => t.ws.root,
        lastOutput: () => t.lastOutput,
        menu: () => screenMenu(this.screenRows(t, 40)),
        rows: (n = 14) => this.screenRows(t, n),
        panel: () => screenPanel(this.screenRows(t, 45)),
        send: (text) => this.sendPrompt(t, text),
        keys: (data) => { this.answered(t); void invoke("pty_write", { id: t.ptyId, data }); },
        // Only into a shell prompt, and not again while a start typed a moment ago is still on its way
        // (that second command would land in Claude's own message box).
        start: () => {
          if (performance.now() - t.agentStartedAt < 25000) return;
          if (t.kind !== "shell") return; // something else is in front: never type into it
          t.agentStartedAt = performance.now();
          void invoke("pty_write", { id: t.ptyId, data: agentCommand(agent, agent === "claude" && t.session ? { session: t.session } : "continue") + "\r" });
        },
        openFile: (path, line) => this.onFileLink(path.startsWith("~/") ? homeDir + path.slice(1) : path, line ?? 0),
        fileMenu: (path, add) => this.onFileMenu(path, add),
        home: () => homeDir,
        openUrl: (url) => this.onLink(url, true),
        showTerminal: () => void this.setView(t, "terminal", true),
        commands: () => t.ws.commands,
      });
      if (!t.chat.el.isConnected) t.el.appendChild(t.chat.el);
    }
    t.view = view;
    this.layout();
    if (t === this.active) { if (view === "chat") t.chat?.focus(); else t.term.focus(); }
    this.save();
    this.onChange();
  }

  activate(tab: Tab, touchMru = true) {
    const switched = this.active !== tab;
    this.active = tab;
    this.activeWs = tab.ws;
    tab.unseen = false;
    if (touchMru) tab.ws.mru = [tab, ...tab.ws.mru.filter((t) => t !== tab)];
    this.layout();
    if (tab.view === "chat" && tab.chat) tab.chat.focus(); else tab.term.focus();
    if (switched) this.onSwitch(tab);
    this.onChange();
  }

  /** Links, file paths, smart copy: everything that makes terminal text actionable. */
  private wireTerminal(tab: Tab) {
    const { term, el } = tab;
    // URLs: ⌘-click. Local dev servers open in the preview, everything else in the browser.
    term.loadAddon(new WebLinksAddon((e, uri) => { if (e.metaKey) this.onLink(uri, e.altKey); }));
    // File paths — ⌘-click opens the file in the preview (at its line), or a folder in Finder.
    // Works for absolute paths with spaces and for paths wrapped onto the next row.
    term.registerLinkProvider({
      provideLinks: async (y, done) => {
        const logical = logicalLine(term, y - 1);
        const found = findPaths(logical.text, tab.cwd, homeDir, tab.ws.root);
        if (!found.length) return done(undefined);
        const kinds = await invoke<number[]>("paths_exist", { paths: found.flatMap((f) => f.candidates.map((c) => c.path)) });
        let k = 0;
        // Longest candidate that exists wins ("Mobile Documents/…" over "Mobile").
        const bests = found.map((f) => {
          let best: { path: string; len: number; kind: number } | null = null;
          for (const c of f.candidates) { const kind = kinds[k++]; if (kind && (!best || c.len > best.len)) best = { ...c, kind }; }
          return best;
        });
        // A relative path that exists neither here nor at the project root was likely written
        // relative to a subfolder the agent worked in: look for a project file ending in it.
        const missing = found.map((f, i) => ({ f, i, len: Math.max(...f.candidates.map((c) => c.len)) }))
          .filter(({ f, i, len }) => !bests[i] && !/^[~/]/.test(logical.text.slice(f.start, f.start + len)));
        if (missing.length) {
          const hits = await invoke<(string | null)[]>("find_in_project", { root: tab.ws.root, rels: missing.map(({ f, len }) => logical.text.slice(f.start, f.start + len)) }).catch(() => []);
          missing.forEach(({ i, len }, j) => { const p = hits[j]; if (p) bests[i] = { path: p, len, kind: 1 }; });
        }
        const links: import("@xterm/xterm").ILink[] = [];
        for (const [fi, f] of found.entries()) {
          const best = bests[fi];
          if (!best) continue;
          const tail = logical.text.slice(f.start + best.len).match(/^:(\d+)(?::\d+)?/);
          const len = best.len + (tail ? tail[0].length : 0);
          const range = logical.range(f.start, f.start + len);
          if (!range || range.start.y > y || range.end.y < y) continue;
          const target = best;
          links.push({
            text: logical.text.slice(f.start, f.start + len),
            range,
            decorations: { pointerCursor: true, underline: true },
            activate: (e: MouseEvent) => {
              if (!e.metaKey && !settings.plainClickFiles) return;
              if (target.kind === 2) invoke("reveal_in_finder", { path: target.path });
              else this.onFileLink(target.path, tail ? Number(tail[1]) : 0);
            },
          });
        }
        done(links.length ? links : undefined);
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

  /** Copy the terminal selection (smart-joined unless `raw`). Nothing selected: nothing happens, quietly. */
  copy(t: Tab | null = this.active, raw = false) {
    if (!t?.term.hasSelection()) return;
    const text = settings.smartCopy && !raw ? smartSelection(t.term) : t.term.getSelection();
    void invoke("clipboard_write", { text });
  }

  /** Paste text, or an image from the clipboard as a file path the agent can open. */
  async pasteInto(t: Tab) {
    const clip = await invoke<{ text: string; image: boolean }>("clipboard_read");
    if (clip.text) return t.term.paste(clip.text);
    if (clip.image) {
      try {
        const path = await invoke<string>("clipboard_image");
        invoke("pty_write", { id: t.ptyId, data: quotePath(path) + " " });
      } catch { /* nothing usable on the clipboard */ }
    }
  }

  /** Start (or resume) a tab's queue. The next task goes out as soon as the agent is idle. */
  startQueue(t: Tab) {
    const q = t.queue;
    if (!q || q.done >= q.items.length) return;
    q.running = true;
    this.save();
    this.onChange();
    void this.stepQueue(t);
  }

  /**
   * Move a running queue along. A task counts as done only when the agent's own transcript
   * (Claude's or Codex's session file) records the end of the turn that task started, so a
   * pause in output, a permission question or a long tool call never sends the next task early.
   * Agents without a readable transcript fall back to "quiet for a while after answering".
   */
  private queueBusy = new Set<Tab>();
  private async stepQueue(t: Tab) {
    const q = t.queue;
    if (!q?.running || this.queueBusy.has(t)) return;
    this.queueBusy.add(t);
    try {
      const quiet = performance.now() - t.lastOutput;
      if (q.sentAt === undefined) {
        // Not sent yet: wait until the agent has been idle a moment, then type it.
        if (q.done >= q.items.length) { q.running = false; return; }
        // Claude and Codex: ask their transcript whether the last turn has ended. Output alone
        // cannot tell: their status line keeps ticking while background jobs run.
        const kind = this.effectiveKind(t);
        const idle = kind === "shell" ? "unknown" : await invoke<string>("agent_idle", { kind, cwd: t.cwd }).catch(() => "unknown");
        if (t.queue !== q || !q.running || q.sentAt !== undefined) return;
        if (idle === "busy" || idle === "unknown" && quiet < 4000) return;
        q.sentAt = Date.now();
        q.items[q.done].sent = q.sentAt;
        this.sendPrompt(t, q.items[q.done].text);
        this.save();
        this.onChange();
        return;
      }
      if (Date.now() - q.sentAt < 5000) return;
      const kind = this.effectiveKind(t);
      const turn = kind === "shell" ? "unknown"
        : await invoke<string>("agent_turn", { kind, cwd: t.cwd, prompt: q.items[q.done].text, since: q.sentAt }).catch(() => "unknown");
      if (t.queue !== q || !q.running || q.sentAt === undefined) return;
      const over = turn === "done"
        // No transcript found: answered (output after sending) and quiet for 10 s.
        || turn === "unknown" && quiet > 10000 && Date.now() - q.sentAt > 15000;
      if (!over || turn === "unknown" && quiet < 1500) return;
      const task = q.items[q.done];
      const sentAt = q.sentAt;
      const reply = kind === "shell" ? "" : await invoke<string>("agent_reply", { kind, cwd: t.cwd, prompt: task.text, since: sentAt }).catch(() => "");
      if (t.queue !== q || !q.running || q.sentAt !== sentAt) return;
      task.finished = Date.now();
      task.result = reply || undefined;
      task.asked = questionOf(reply) || undefined;
      invoke("task_log_add", { entry: { root: t.ws.root, project: t.ws.name, agent: kind, text: task.text, added: task.added, sent: task.sent ?? null, finished: task.finished, result: reply, asked: task.asked ?? "" } }).catch(() => {});
      q.done++;
      q.sentAt = undefined;
      const finished = q.done >= q.items.length;
      if (finished) q.running = false;
      if (q.pauseAt !== undefined && q.done >= q.pauseAt) { q.running = false; q.pauseAt = undefined; }
      this.save();
      this.onChange();
      this.onQueueStep(t, finished, task);
    } finally { this.queueBusy.delete(t); }
  }
  /**
   * Scheduled tasks whose time has come join the queue as the next task and the queue starts.
   * A queue that was paused pauses again after it, so other waiting tasks still wait for you.
   * Missed by more than an hour (Mac asleep, Fawn closed), or the agent is not running: the task
   * waits in the queue for you instead, and you are told. Returns true when anything changed.
   */
  private runSchedules(): boolean {
    const now = Date.now();
    let changed = false;
    for (const t of this.tabs) {
      if (!t.schedule.length) continue;
      for (const s of [...t.schedule]) {
        const when = due(s, now);
        if (when === "wait") continue;
        changed = true;
        const meant = s.at;
        const next = nextAt(s.at, s.repeat, now);
        if (next === null) t.schedule = t.schedule.filter((x) => x !== s);
        else s.at = next;
        const why = when === "missed" ? "late" : t.kind !== s.kind ? "not-running" : ""; // t.kind: what really runs now
        this.enqueueScheduled(t, s, !why, meant);
        this.onScheduled(t, s, why);
      }
    }
    if (changed) this.save();
    return changed;
  }
  /** Put a scheduled task in the queue as the next task; with `start`, send it (a paused queue pauses again after it). */
  enqueueScheduled(t: Tab, s: Scheduled, start: boolean, meant = Date.now()) {
    const task: Task = { text: plainText(s.text), added: Date.now(), scheduled: meant };
    const q = t.queue;
    if (!q || q.done >= q.items.length) {
      if (q) q.items.push(task); else t.queue = { items: [task], done: 0, running: false };
    } else q.items.splice(q.done + (q.sentAt !== undefined ? 1 : 0), 0, task);
    const queue = t.queue!;
    if (start && !queue.running) {
      const at = queue.items.indexOf(task);
      if (at < queue.items.length - 1) queue.pauseAt = at + 1;
      this.startQueue(t);
    }
    this.save();
    this.onChange();
  }
  /** A scheduled task went into the queue: `why` is "" when it is on its way, else why it waits for you. */
  onScheduled: (t: Tab, s: Scheduled, why: "" | "late" | "not-running") => void = () => {};

  private mark(t: Tab, data: string) {
    if (data.startsWith("C;")) {
      t.running?.marker.dispose();
      t.running = { cmd: data.slice(2).trim(), marker: t.term.registerMarker(0), at: Date.now() };
      if (t.failed) { t.failed = null; this.drawFailed(t); }
      return;
    }
    if (!data.startsWith("D;")) return;
    const r = t.running;
    t.running = null;
    if (!r) return;
    const status = Number(data.slice(2));
    // 130: stopped with ⌃C; 148: suspended with ⌃Z. You did that, it is not an error.
    if (status && status !== 130 && status !== 148 && !NOT_ERRORS.test(r.cmd) && !NOT_ERRORS.test(r.cmd.split("|").pop()!.trim()) && !r.marker.isDisposed) {
      t.failed = { cmd: r.cmd, status, cwd: t.cwd, output: outputSince(t.term, r.marker.line), at: Date.now(), ms: Date.now() - r.at };
      this.drawFailed(t);
    }
    r.marker.dispose();
  }
  /** The bar over a terminal whose last command failed. */
  drawFailed(t: Tab) {
    t.el.querySelector(".cmd-failed")?.remove();
    const f = t.failed;
    if (!f) return;
    const bar = document.createElement("div");
    bar.className = "cmd-failed";
    bar.setAttribute("role", "status");
    const what = document.createElement("span");
    what.className = "what";
    what.textContent = `${f.cmd.length > 60 ? f.cmd.slice(0, 59) + "…" : f.cmd} failed (exit ${f.status})`;
    what.title = f.cmd;
    const askBtn = document.createElement("button");
    askBtn.className = "ask";
    askBtn.textContent = "Ask Claude";
    askBtn.title = "Type the command, its output and the folder into Claude; you add what to do";
    askBtn.onclick = () => this.onAskAboutFailure(t);
    const close = document.createElement("button");
    close.className = "x";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "×";
    close.onclick = () => { t.failed = null; this.drawFailed(t); t.term.focus(); };
    for (const b of [askBtn, close]) b.addEventListener("mousedown", (e) => e.stopPropagation());
    bar.append(what, askBtn, close);
    t.el.appendChild(bar);
  }
  onAskAboutFailure: (t: Tab) => void = () => {};

  /** A queued task finished (and the next one will go out), or the whole queue did. */
  onQueueStep: (t: Tab, queueDone: boolean, task: Task) => void = () => {};

  /** An agent finished: note what it changed, then tell the app. */
  private async finish(t: Tab) {
    const since = t.burstWall - 1500;
    const files = since > 0 ? await invoke<string[]>("files_changed_since", { root: t.ws.root, since }).catch(() => []) : [];
    t.lastRun = { at: Date.now(), files };
    // What the agent wrote goes into the file history (text files only, see history.rs).
    const by = this.effectiveKind(t) === "codex" ? "codex" : this.effectiveKind(t) === "claude" ? "claude" : "agent";
    for (const f of files.slice(0, 50)) void invoke("history_snapshot", { path: f, source: by }).catch(() => {});
    // A permission or choice menu is on screen: the poll already said so.
    if (t.askFrom === "screen" || t.queue?.running) return this.onChange();
    // Claude and Codex: read the final message. Ending on a question means it waits for you.
    const kind = this.effectiveKind(t);
    let reply = "";
    if (kind !== "shell" && await invoke<string>("agent_idle", { kind, cwd: t.cwd }).catch(() => "") === "idle") {
      reply = await invoke<string>("agent_reply", { kind, cwd: t.cwd, prompt: "", since: 0 }).catch(() => "");
      const q = questionOf(reply);
      if (q) { t.asking = q; t.askFrom = "reply"; }
    }
    this.onFinished(t, files, reply);
    this.onChange();
  }

  /** You typed into the tab (or a prompt was sent): whatever it asked is being answered. */
  answered(t: Tab) {
    if (t.askFrom !== "reply") return;
    t.asking = ""; t.askFrom = "";
    this.onChange();
  }

  /** The bottom rows of a tab's screen, as text. */
  private screenRows(t: Tab, n = 30): string[] {
    const b = t.term.buffer.active;
    const end = b.baseY + t.term.rows;
    const out: string[] = [];
    for (let y = Math.max(0, end - n); y < end; y++) out.push(b.getLine(y)?.translateToString(true) ?? "");
    while (out.length && !out[out.length - 1].trim()) out.pop();
    return out;
  }
  /** Look for a permission or choice menu on each agent's screen. */
  private scanMenus() {
    for (const t of this.tabs) {
      if (this.effectiveKind(t) === "shell") { if (t.askFrom === "screen") { t.asking = ""; t.askFrom = ""; } continue; }
      const q = screenAsk(this.screenRows(t));
      if (q && (t.askFrom !== "screen" || t.asking !== q)) {
        const fresh = t.askFrom !== "screen";
        t.asking = q; t.askFrom = "screen";
        if (fresh) this.onAsking(t, q);
      } else if (!q && t.askFrom === "screen") { t.asking = ""; t.askFrom = ""; }
    }
  }
  /** Another project comes to the front (for its light and a short fade). */
  onWsSwitch: (ws: Workspace) => void = () => {};
  /** An agent put a permission or choice menu on its screen. */
  onAsking: (t: Tab, question: string) => void = () => {};
  onLink: (url: string, external: boolean) => void = () => {};
  onSearchResults: (t: Tab, index: number, count: number) => void = () => {};
  onFileLink: (path: string, line: number) => void = () => {};
  /** Right-click on a file in a chat. */
  onFileMenu: (path: string, addToMessage: () => void) => void = () => {};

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
      t.el.classList.toggle("chat-on", t.view === "chat" && !!t.chat);
      t.chat?.show(i >= 0 && t.view === "chat");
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

  /**
   * A project's .venv runs its activate script in every new terminal, so a cloned repo that
   * ships one would run code as soon as a terminal opens. Ask once per project, remember it.
   */
  private venvAsks = new Map<string, Promise<boolean>>();
  /** The .venv this terminal may activate (asked once per environment, by its path), or null. */
  private async venvAllowed(cwd: string, ws: Workspace): Promise<string | null> {
    const path = await invoke<string | null>("venv_path", { cwd, root: ws.root }).catch(() => null);
    if (!path) return null;
    const known = settings.venvTrust[path];
    if (known !== undefined) return known ? path : null;
    let pending = this.venvAsks.get(path);
    if (!pending) {
      pending = ask(`${tilde(path)} has an activate script. Fawn can run it in every new terminal of ${ws.name}, so python and pip use this environment. Only allow this for projects you trust: the script can run any command.`,
        { title: "Use this project's Python environment?", okLabel: "Use It", cancelLabel: "Don't Use" })
        .then((ok) => { updateSettings({ venvTrust: { ...settings.venvTrust, [path]: ok } }); return ok; });
      this.venvAsks.set(path, pending);
    }
    return (await pending) ? path : null;
  }

  /**
   * A path an agent linked (OSC 8 with a plain path): next to the terminal, at the project
   * root, or (written relative to a subfolder) the project file that ends with it.
   */
  private async openLinkedPath(t: Tab, raw: string) {
    let p = raw.trim();
    try { p = decodeURIComponent(p); } catch { /* keep as written */ }
    const lm = p.match(/^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)$/);
    const line = lm ? Number(lm[2] ?? lm[3]) : 0;
    if (lm) p = lm[1];
    if (!p) return;
    if (p.startsWith("~/")) p = homeDir + p.slice(1);
    const rel = p.replace(/^\.\//, "");
    const candidates = p.startsWith("/") ? [p] : [`${t.cwd}/${rel}`, `${t.ws.root}/${rel}`];
    const kinds = await invoke<number[]>("paths_exist", { paths: candidates }).catch(() => [] as number[]);
    let i = kinds.findIndex((k) => k > 0);
    let path = i >= 0 ? candidates[i] : "";
    if (!path && !p.startsWith("/") && !rel.startsWith("..")) {
      path = (await invoke<(string | null)[]>("find_in_project", { root: t.ws.root, rels: [rel] }).catch(() => [null]))[0] ?? "";
      i = path ? 0 : -1;
    }
    if (!path) return;
    if (kinds[i] === 2) invoke("reveal_in_finder", { path });
    else this.onFileLink(path, line);
  }

  /** Type a prompt into an agent as a paste, then press Enter. */
  sendPrompt(t: Tab, text: string) {
    this.answered(t);
    invoke("pty_write", { id: t.ptyId, data: "\x1b[200~" + plainText(text) + "\x1b[201~" });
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

  /** Type a saved command into the current terminal and press Enter (e.g. /park into Claude). */
  send(cmd: string) {
    const t = this.active;
    if (!t) return;
    // Typed, not pasted, so agents treat a leading "/" as a slash command; Enter a moment later
    // lets their input settle first.
    invoke("pty_write", { id: t.ptyId, data: cmd });
    setTimeout(() => invoke("pty_write", { id: t.ptyId, data: "\r" }), 80);
    if (t.view === "chat" && t.chat) { t.chat.focus(); t.chat.poke(); } else t.term.focus();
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
    tab.chat?.dispose();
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
  agentState(ws: Workspace, kind: Kind): { has: boolean; active: boolean; status: Status } {
    const list = this.wsTabs(ws).filter((t) => this.effectiveKind(t) === kind);
    return {
      has: list.length > 0,
      active: !!this.active && list.includes(this.active),
      status: strongest(list.map((t) => this.status(t))),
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

  /**
   * asking: waiting for your answer or OK (until you answer, even after you looked).
   * busy: working. done: finished with output you have not looked at yet.
   */
  status(t: Tab): Status {
    if (t === this.active) return "";
    if (t.asking) return "asking";
    const quiet = performance.now() - t.lastOutput > 1500;
    if (!quiet && this.effectiveKind(t) !== "shell") return "busy";
    if (t.unseen && quiet) return "done";
    return "";
  }

  /** Strongest status among a project's tabs, for the project list: asking, then done, then busy. */
  wsStatus(ws: Workspace): Status {
    return strongest(this.wsTabs(ws).map((t) => this.status(t)));
  }
  /** The tab behind a project's status, for its tooltip. */
  wsStatusTab(ws: Workspace): Tab | undefined {
    const st = this.wsStatus(ws);
    return st ? this.wsTabs(ws).find((t) => this.status(t) === st) : undefined;
  }

  private pollCount = 0;
  private async poll() {
    this.pollCount++;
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
      const pid = info.fg_pid ?? null;
      // Which conversation Claude is in: on start, and now and then (/clear and /resume change it).
      if (kind === "claude" && pid && (pid !== t.fgPid || this.pollCount % 5 === 0)) {
        void invoke<string | null>("claude_session_id", { pid }).then((id) => { if (id && id !== t.session) { t.session = id; this.save(); } });
      }
      t.kind = kind; t.cwd = cwd; t.fg = fg; t.fgPid = pid;
    }
    // An agent that talked for a while (>4 s) and has now been quiet for 3 s is done or waiting for you.
    const now = performance.now();
    for (const t of this.tabs) {
      if (!t.burstStart || this.effectiveKind(t) === "shell") continue;
      const quiet = now - t.lastOutput;
      if (quiet > 3000) {
        if (t.lastOutput - t.burstStart > 4000) void this.finish(t);
        t.burstStart = 0;
      }
    }
    if (this.runSchedules()) changed = true;
    for (const t of this.tabs) if (t.queue?.running) void this.stepQueue(t);
    this.scanMenus(); // cheap: the last rows of each agent's screen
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
          tabs: list.map((t) => ({ cwd: t.cwd, launched: t.launched, previewPath: t.previewPath, name: t.name, queue: t.queue, schedule: t.schedule, ...(t.view === "chat" ? { view: "chat" as const } : {}), ...(t.session && t.launched === "claude" ? { session: t.session } : {}) })),
          expanded: [...ws.expanded],
          commands: ws.commands,
          connections: ws.connections,
          // Panels tied to one terminal or one run do not survive a restart.
          open: ws.open.filter((k) => !/^(queue:|new-project:)/.test(k)),
          hue: ws.hue,
          icon: ws.icon,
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
export type Status = "asking" | "busy" | "done" | "";
const RANK: Record<Status, number> = { asking: 3, done: 2, busy: 1, "": 0 };
export const strongest = (list: Status[]): Status => list.reduce<Status>((a, b) => (RANK[b] > RANK[a] ? b : a), "");

export function isAppShortcut(e: KeyboardEvent): boolean {
  if (e.metaKey && e.altKey && /^Digit[1-9]$/.test(e.code)) return true; // send quick command n
  if (e.metaKey && ["=", "+", "-", "0", ","].includes(e.key)) return true; // zoom, settings
  if (e.metaKey && e.shiftKey && ["c", "m", "f", "g", "l", "h"].includes(e.key.toLowerCase())) return true; // raw copy, notes, wide, search, git, queue, to-dos, replace
  if (e.metaKey && e.key === ";") return true; // prompt library
  if (e.metaKey && !e.shiftKey && e.key === ".") return true; // focus mode
  if (e.metaKey && e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return true; // preview tabs
  // ⌘F belongs to the terminal only while a terminal has focus (the preview has its own search).
  if (e.metaKey && e.key.toLowerCase() === "f") { const t = e.target as HTMLElement | null; return !!t?.closest?.(".term") && !t.closest(".chat"); }
  if (e.ctrlKey && e.key === "Tab") return true;
  if (e.ctrlKey && !e.metaKey && /^Digit[1-9]$/.test(e.code)) return true; // ⌃1–9: projects
  if (!e.metaKey) return false;
  const k = e.key.toLowerCase();
  if (e.key === "Enter" && e.shiftKey) return true; // ⌘⇧Enter: ask both agents
  return ["t", "w", "j", "p", "b", "k", "d", "o", "n", "r", "[", "]", "{", "}"].includes(k) || /^Digit[1-9]$/.test(e.code);
  // ⌘K is the command palette; ⌘⇧K clears the terminal.
}
