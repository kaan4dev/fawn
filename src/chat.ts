/**
 * Chat view of a Claude terminal. The conversation comes from Claude Code's own transcript
 * (chat.rs reads it as it grows); everything you do here goes to the same terminal: messages are
 * typed into Claude, menu choices are key presses, Stop is Esc. So Chat and Terminal are two
 * views of one running Claude, and switching between them loses nothing.
 */
import { invoke } from "@tauri-apps/api/core";
import { marked } from "marked";
import { safeHtml, neuterLinks, escapeHtml } from "./util";
import { icon } from "./icons";
import { acceptFiles } from "./attachfield";
import { menuKeys, freeTextOption, inputBoxText, type ScreenMenu, type ScreenPanel } from "./reply";

type Item =
  | { k: "user"; text: string; images: number; ts?: string }
  | { k: "cmd"; text: string }
  | { k: "text"; text: string }
  | { k: "tool"; id: string; name: string; input: Record<string, unknown> }
  | { k: "result"; id: string; err: boolean; text: string; patch?: { old: number; new: number; lines: string[] }[]; created?: string[]; total?: number; file?: string }
  | { k: "queued"; text: string }
  | { k: "model"; name: string }
  | { k: "end"; ms: number | null }
  | { k: "compact" };

interface Chunk { items: Item[]; next: number; partial: boolean; reset: boolean; last: string | null }
interface Source { session: string; path: string }

export interface ChatHost {
  /** Claude is the foreground process of the terminal. */
  running(): boolean;
  /** Claude's process id, to find its session. */
  pid(): number | null;
  cwd(): string;
  /** The project's folder (commands and files for completion). */
  root(): string;
  /** Last terminal output, performance.now() time: Claude redraws its spinner while it works. */
  lastOutput(): number;
  menu(): ScreenMenu | null;
  /** A panel a command opened (/usage, /model…), closed with Esc. */
  panel(): ScreenPanel | null;
  /** The terminal's bottom rows: Claude's spinner line says what it is doing. */
  rows(n?: number): string[];
  send(text: string): void;
  keys(data: string): void;
  start(): void;
  openFile(path: string, line?: number): void;
  /** Right-click on a file in the chat: Preview, Reveal in Finder, Copy Path… */
  fileMenu(path: string, addToMessage: () => void): void;
  home(): string;
  openUrl(url: string): void;
  showTerminal(): void;
}

const QUIET = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const base = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
const str = (v: unknown) => (typeof v === "string" ? v : "");

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** Claude's spinner line ("✻ Thinking… (12s · ↓ 300 tokens · esc to interrupt)") as "Thinking… 12s · ↓ 300 tokens". */
export function spinnerText(rows: string[]): string {
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - 12); i--) {
    const m = rows[i].match(/^\s*[✻✶✳✢·✽*⏺]\s*([^\s(][^(]*?…)\s*(?:\(([^)]*)\))?\s*$/);
    if (m) {
      const extra = (m[2] ?? "").split("·").map((x) => x.trim()).filter((x) => x && !/esc to interrupt|running .* hook/i.test(x)).join(" · ");
      return extra ? `${m[1]} ${extra}` : m[1];
    }
  }
  return "";
}

const PLACEHOLDER = "Message Claude";
const keyOf = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 48);

interface Pending { text: string; key: string; el: HTMLElement; note: HTMLElement; sent: number; done: boolean; queued: boolean; now: boolean }

function seconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export class ChatView {
  readonly el = el("div", "chat");
  private scroller = el("div", "chat-scroll");
  private feed = el("div", "chat-feed");
  private live = el("div", "chat-live");
  private input = el("textarea", "chat-input");
  private stopBtn = el("button", "chat-stop");
  private modelBtn = el("button", "chat-pill");
  private planBtn = el("button", "chat-pill");
  private model = "";
  private state = el("span", "chat-state");
  private src: Source | null = null;
  private offset = 0;
  /** The last line of the conversation read so far: a line that does not follow it is a rewind. */
  private last: string | null = null;
  private timer = 0;
  private visible = false;
  private reading = false;
  private tools = new Map<string, HTMLElement>();
  private toolNames = new Map<string, string>();
  private group: { el: HTMLElement; sum: HTMLElement; list: HTMLElement; n: number; names: string[] } | null = null;
  private menuSig = "";
  /** Messages shown before Claude's transcript has them. */
  private pending: Pending[] = [];
  /** Poll quickly until then: right after sending, and while Claude works. */
  private fastUntil = 0;

  constructor(private host: ChatHost) {
    ChatView.wakeAll.add(this);
    this.scroller.append(this.feed, this.live);
    const composer = el("div", "chat-composer");
    this.input.rows = 1;
    this.input.placeholder = PLACEHOLDER;
    this.input.title = "Enter sends, Shift-Enter adds a line. / for commands; paste images or drop files.";
    this.input.spellcheck = false;
    acceptFiles(this.input);
    this.input.addEventListener("input", () => this.autosize());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); }
      else if (e.key === "Escape" && this.working() && !this.input.value) { e.preventDefault(); this.host.keys("\x1b"); }
    });
    this.stopBtn.innerHTML = `<i></i><span>Stop</span>`;
    this.stopBtn.title = "Stop Claude (Esc)";
    this.stopBtn.addEventListener("click", () => this.host.keys("\x1b"));
    const sendBtn = el("button", "chat-send");
    sendBtn.innerHTML = icon("up", 14);
    sendBtn.title = "Send (Enter). Shift-Enter for a new line.";
    sendBtn.addEventListener("click", () => this.submit());
    // Model and Plan mode, without typing a command.
    this.modelBtn.title = "Model Claude uses here";
    this.modelBtn.addEventListener("click", (e) => { e.stopPropagation(); this.modelMenu(); });
    this.planBtn.textContent = "Plan";
    this.planBtn.title = "Plan mode: Claude plans first and asks before changing anything (Shift-Tab in the terminal)";
    this.planBtn.addEventListener("click", () => void this.togglePlan());
    const bar = el("div", "chat-bar");
    bar.append(this.state, this.modelBtn, this.planBtn, this.stopBtn, sendBtn);
    composer.append(this.input, bar);
    // "/" commands and "@" files, loaded with the chat (small, no dependencies beyond invoke).
    void import("./complete").then(({ Completer }) => { const c = new Completer(this.input, () => this.host.root()); composer.prepend(c.el); });
    this.el.append(this.scroller, composer);
    this.el.addEventListener("click", (e) => {
      const r = (e.target as HTMLElement).closest<HTMLElement>(".chat-reveal");
      if (r) { e.preventDefault(); e.stopPropagation(); void invoke("reveal_in_finder", { path: this.abs(r.dataset.reveal!) }); return; }
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-path]");
      if (a && a.dataset.path) { e.preventDefault(); this.host.openFile(this.abs(a.dataset.path), Number(a.dataset.line ?? 0)); }
    });
    this.el.addEventListener("contextmenu", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-path]");
      if (!a?.dataset.path) return;
      e.preventDefault();
      const path = this.abs(a.dataset.path);
      this.host.fileMenu(path, () => {
        const q = /[\s'"\\$`]/.test(path) ? `'${path.replace(/'/g, "'\\''")}'` : path;
        this.input.value = (this.input.value && !/\s$/.test(this.input.value) ? this.input.value + " " : this.input.value) + q + " ";
        this.autosize(); this.input.focus();
      });
    });
  }

  focus() { this.input.focus(); }

  /** macOS slows timers in a window that is behind others: catch up the moment Fawn is in front. */
  private static wakeAll = new Set<ChatView>();
  static {
    // Only in the app's window (unit tests load this module without one).
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      const wake = () => { for (const v of ChatView.wakeAll) if (v.visible) void v.tick(true); };
      window.addEventListener("focus", wake);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });
    }
  }

  /** A path as written in the chat (~/x, relative to the project, absolute) as an absolute one. */
  private abs(p: string): string {
    if (p.startsWith("~/")) return this.host.home() + p.slice(1);
    if (p.startsWith("/")) return p;
    return this.host.cwd().replace(/\/$/, "") + "/" + p.replace(/^\.\//, "");
  }

  /** Something was typed into Claude from outside the chat (a quick command): look sooner. */
  poke() { this.fastUntil = performance.now() + 8000; void this.tick(true); }

  show(on: boolean) {
    this.visible = on;
    clearTimeout(this.timer);
    if (on) void this.tick();
  }

  dispose() { this.visible = false; clearTimeout(this.timer); this.el.remove(); ChatView.wakeAll.delete(this); }

  private submit() {
    const text = this.input.value.trim();
    if (!text) return;
    // A question that takes an answer in your own words: what you write is that answer.
    const open = this.host.running() ? this.host.menu() : null;
    const free = open ? freeTextOption(open) : -1;
    if (open && free >= 0) {
      this.input.value = "";
      this.autosize();
      void this.answerFree(open, free, text);
      return;
    }
    // Any other menu would take the message's Enter as its answer: answer it first.
    if (open) {
      const ask = this.live.querySelector<HTMLElement>(".chat-ask");
      ask?.classList.remove("nudge"); void ask?.offsetWidth; ask?.classList.add("nudge");
      this.state.textContent = "Answer Claude's question first. Your message is kept.";
      return;
    }
    this.input.value = "";
    this.autosize();
    void this.deliver(this.addPending(text));
  }

  /**
   * Keep a message here until Claude is free (it reads queued messages only when its turn ends
   * anyway), so it can be edited or removed meanwhile. Send now hands it to Claude's own queue.
   */
  private heldUI(p: Pending) {
    if (p.el.classList.contains("held")) return;
    p.el.classList.add("held");
    p.note.replaceChildren(document.createTextNode("Waiting for Claude to finish "));
    const edit = el("button", "", "Edit"), remove = el("button", "", "Remove"), now = el("button", "", "Send now");
    const drop = (back: boolean) => {
      p.done = true; p.el.remove();
      this.pending = this.pending.filter((x) => x !== p);
      if (back) { this.input.value = this.input.value ? p.text + "\n" + this.input.value : p.text; this.autosize(); this.input.focus(); }
    };
    edit.addEventListener("click", () => drop(true));
    remove.addEventListener("click", () => drop(false));
    now.title = "Give it to Claude now; Claude reads it when its current step ends";
    now.addEventListener("click", () => { p.now = true; });
    p.note.append(edit, remove, now);
  }

  private async hold(p: Pending) {
    this.heldUI(p);
    let idleSince = 0;
    while (!p.done) {
      await new Promise((r) => setTimeout(r, 300));
      if (!this.host.running()) return;
      const asking = !!this.host.menu();
      if (p.now && !asking) break;
      const free = !this.working() && !asking && !this.host.panel();
      idleSince = free ? idleSince || performance.now() : 0;
      if (idleSince && performance.now() - idleSince > 1200) break;
    }
    if (!p.done) { p.el.classList.remove("held"); p.note.textContent = "Sending…"; }
  }

  private async waitFor(f: () => boolean, ms: number): Promise<boolean> {
    const end = performance.now() + ms;
    while (performance.now() < end) { if (f()) return true; await new Promise((r) => setTimeout(r, 100)); }
    return f();
  }

  /**
   * Edit a message Claude already answered: Claude's rewind (Esc Esc) goes back to before it.
   * Fawn finds the message in Claude's list and opens it; you choose in the menu that follows
   * (go back, summarize, or never mind; restoring code is never picked for you). The message
   * then comes back to the box here to edit.
   */
  private async editSent(bubble: HTMLElement, text: string) {
    if (!this.host.running() || this.working() || this.host.menu()) { this.state.textContent = "Wait until Claude is done, then edit."; return; }
    await this.closePanel();
    const LIST = /restore the code and\/or conversation to the point before/i;
    const listRows = () => { const r = this.host.rows(45); const h = r.findIndex((l) => LIST.test(l)); return h < 0 ? null : r.slice(h + 1); };
    const listOpen = () => !!listRows();
    this.host.keys("\x1b"); await new Promise((r) => setTimeout(r, 250)); this.host.keys("\x1b");
    if (!(await this.waitFor(listOpen, 3000))) { this.state.textContent = "Claude did not open its list of messages. Use the terminal to edit."; return; }
    const want = keyOf(text.split("\n")[0]).slice(0, 28).toLowerCase();
    const selected = () => {
      const rows = listRows() ?? [];
      for (const l of rows) { const m = l.match(/^\s*❯\s+(.*)$/); if (m) return keyOf(m[1]).toLowerCase(); }
      return "";
    };
    // The same words may have been sent more than once: skip the later copies.
    const same = [...this.feed.querySelectorAll<HTMLElement>(".chat-user")].filter((u) => !u.closest(".rewound") && keyOf((u.firstChild?.textContent ?? "").split("\n")[0]).slice(0, 28).toLowerCase() === want);
    let skip = Math.max(0, same.length - 1 - same.indexOf(bubble));
    let found = false, lastSel = "", stuck = 0;
    for (let k = 0; k < 150; k++) {
      const sel = selected();
      const hit = !!sel && (sel.startsWith(want) || want.startsWith(sel.replace(/…$/, "")));
      if (hit && skip === 0) { found = true; break; }
      if (hit && sel !== lastSel) skip--;
      // At the top of the list the selection stops moving.
      stuck = sel === lastSel && k > 0 ? stuck + 1 : 0;
      if (stuck > 3) break;
      lastSel = sel;
      this.host.keys("\x1b[A");
      await new Promise((r) => setTimeout(r, 110));
    }
    if (!found) { this.host.keys("\x1b"); this.state.textContent = "That message is not in Claude's list (it may be before a compaction)."; return; }
    this.host.keys("\r");
    this.rewinding = { bubble, text };
    this.fastUntil = performance.now() + 60000;
    void this.tick(true);
  }
  private rewinding: { bubble: HTMLElement; text: string } | null = null;

  /** After the rewind menu: the message is back in Claude's box; bring it here to edit. */
  private async afterRewind() {
    const r = this.rewinding;
    if (!r || this.host.menu()) return;
    this.rewinding = null;
    await new Promise((res) => setTimeout(res, 400));
    const box = inputBoxText(this.host.rows());
    if (!box) return; // Never mind, or summarized
    this.host.keys("\x7f".repeat(Math.min(r.text.length + 40, 4000)));
    // What follows that message is no longer in the conversation.
    let n: Element | null = r.bubble;
    while (n) { n.classList.add("rewound"); n = n.nextElementSibling; }
    this.input.value = r.text;
    this.autosize();
    this.input.focus();
    this.state.textContent = "Edit your message and press Enter.";
  }

  private drawModel() {
    const m = this.model.match(/claude-(\w+)-(\d+)-(\d+)/);
    this.modelBtn.textContent = m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : "Model";
  }

  /** Plan mode is on when Claude's status line says so. */
  private planOn(): boolean { return this.host.rows(6).some((l) => /plan mode on/i.test(l)); }

  private idleForCommand(): boolean {
    if (!this.host.running()) { this.state.textContent = "Claude is not running."; return false; }
    if (this.working() || this.host.menu()) { this.state.textContent = "Wait until Claude is free, then switch."; return false; }
    return true;
  }

  private modelMenu() {
    if (!this.idleForCommand()) return;
    const box = el("div", "chat-complete chat-model-menu");
    const close = () => { box.remove(); removeEventListener("mousedown", away, true); };
    const away = (e: MouseEvent) => { if (!box.contains(e.target as Node)) close(); };
    for (const [name, arg, what] of [["Opus", "opus", "Most capable"], ["Sonnet", "sonnet", "Fast and capable"], ["Haiku", "haiku", "Fastest, for small tasks"], ["Default", "default", "The model your plan suggests"]]) {
      const row = el("div", "cc-row");
      row.append(el("span", "cc-label", name), el("span", "cc-detail", what));
      row.addEventListener("click", () => {
        close();
        // Typed, not pasted, so Claude reads it as its /model command.
        this.host.keys(`/model ${arg}`);
        setTimeout(() => this.host.keys("\r"), 120);
        this.state.textContent = `Switching to ${name}…`;
        setTimeout(() => { if (this.state.textContent?.startsWith("Switching")) this.state.textContent = ""; }, 4000);
        this.fastUntil = performance.now() + 6000;
      });
      box.append(row);
    }
    this.modelBtn.parentElement!.parentElement!.append(box);
    addEventListener("mousedown", away, true);
  }

  /** Shift-Tab moves Claude through its modes; stop when plan mode is on (or off). */
  private async togglePlan() {
    if (!this.idleForCommand()) return;
    const want = !this.planOn();
    for (let i = 0; i < 5 && this.planOn() !== want; i++) {
      this.host.keys("\x1b[Z");
      await new Promise((r) => setTimeout(r, 350));
    }
    this.planBtn.classList.toggle("on", this.planOn());
    if (this.planOn() !== want) this.state.textContent = "Plan mode did not change. Use Shift-Tab in the terminal.";
  }

  /** Answer a menu in your own words: go to its "Type something" option, type, press Enter. */
  private async answerFree(m: ScreenMenu, index: number, text: string) {
    const keys = menuKeys(m, index).slice(0, -1);
    for (const k of keys) { this.host.keys(k); await new Promise((r) => setTimeout(r, 80)); }
    await new Promise((r) => setTimeout(r, 250));
    this.host.keys(text.replace(/\s*\n\s*/g, " "));
    await new Promise((r) => setTimeout(r, 200));
    this.host.keys("\r");
    this.input.placeholder = PLACEHOLDER;
    this.menuSig = "x";
    this.fastUntil = performance.now() + 10000;
    void this.tick(true);
  }

  /** Close a command's panel (Esc) so a message reaches Claude's message box. */
  private async closePanel() {
    if (!this.host.running() || !this.host.panel()) return;
    this.host.keys("\x1b");
    const end = performance.now() + 2500;
    while (this.host.panel() && performance.now() < end) await new Promise((r) => setTimeout(r, 100));
  }

  private addPending(text: string): Pending {
    const b = el("div", "chat-user pending");
    b.textContent = text;
    const note = el("div", "chat-pending-note", "Sending…");
    const wrap = el("div", "chat-user-wrap");
    wrap.append(b, note);
    this.feed.querySelector(".chat-empty")?.remove();
    wrap.classList.add("enter");
    this.feed.append(wrap);
    const p: Pending = { text, key: keyOf(text), el: wrap, note, sent: 0, done: false, queued: false, now: false };
    this.pending.push(p);
    this.stick(true);
    return p;
  }

  /** Claude is up, quiet and not asking anything: ready to take a message. */
  private async ready(ms: number): Promise<"ready" | "menu" | "timeout"> {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      if (this.host.running()) {
        if (this.host.menu()) return "menu";
        if (performance.now() - this.host.lastOutput() > 1200) return "ready";
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return "timeout";
  }

  /** Messages go out one at a time: the next only once Claude has taken the previous one. */
  private outbox: Promise<void> = Promise.resolve();
  private deliver(p: Pending): Promise<void> {
    // Behind a busy Claude or another message: show it as waiting (editable) right away.
    if (this.host.running() && (this.working() || this.host.menu() || this.pending.some((x) => x !== p && !x.done && !x.queued && x.sent === 0))) this.heldUI(p);
    const run = this.outbox.then(() => this.deliverNow(p));
    this.outbox = run.catch(() => {});
    return run;
  }

  private async deliverNow(p: Pending) {
    p.el.classList.remove("failed");
    if (!this.host.running()) {
      // Never type a message into the shell: start Claude and wait until it can take it.
      p.note.textContent = "Starting Claude…";
      this.host.start();
      const r = await this.ready(40000);
      if (r !== "ready") return this.fail(p, r === "menu" ? "Claude asked something first. Answer it above, then retry." : "Claude did not start. Look at the terminal.");
    }
    if (p.done) return;
    // While Claude works (or asks something), the message waits here, where it can still be edited.
    if (this.host.running() && (this.working() || this.host.menu())) { await this.hold(p); if (p.done) return; }
    await this.closePanel();
    p.el.classList.remove("held"); p.note.textContent = "Sending…";
    p.sent = performance.now();
    this.fastUntil = performance.now() + 20000;
    this.host.send(p.text);
    void this.tick(true);
    // Until Claude has it: its message box empties (sent, or queued while it works). If our text
    // still sits there, the Enter came too early (Claude was still taking the paste): press it again.
    const end = performance.now() + 4000;
    let nudged = false;
    while (performance.now() < end && !p.done && !p.queued) {
      await new Promise((r) => setTimeout(r, 200));
      const box = inputBoxText(this.host.rows());
      if (box === "") break;
      const ours = !!box && (box.includes(p.key.slice(0, 24)) || /\[Pasted text/.test(box));
      if (ours && !nudged && performance.now() - p.sent > 700) { this.host.keys("\r"); nudged = true; }
    }
    // Not in Claude's transcript after a while, and Claude is not busy (it queues while busy): say so.
    const check = () => {
      if (p.done) return;
      if (this.working() || this.host.menu()) { setTimeout(check, 4000); return; }
      this.fail(p, "Not delivered.");
    };
    setTimeout(check, 8000);
  }

  private fail(p: Pending, why: string) {
    if (p.done) return;
    p.el.classList.add("failed");
    p.note.replaceChildren(document.createTextNode(why + " "));
    const retry = el("button", "", "Retry");
    retry.addEventListener("click", () => {
      if (this.host.running() && this.host.menu()) { this.state.textContent = "Answer Claude's question first."; return; }
      void this.deliver(p);
    });
    const term = el("button", "", "Show terminal");
    term.addEventListener("click", () => this.host.showTerminal());
    p.note.append(retry, term);
  }

  /** The transcript has a message we showed early: drop the early copy. */
  private settle(text: string, queued: boolean): boolean {
    const k = keyOf(text);
    const p = this.pending.find((x) => !x.done && (k.startsWith(x.key) || x.key.startsWith(k)));
    if (!p) return false;
    if (queued) { p.queued = true; p.el.classList.remove("failed"); p.note.textContent = "Queued: Claude reads it when its current step ends"; return true; }
    p.done = true;
    p.el.remove();
    this.pending = this.pending.filter((x) => x !== p);
    return false;
  }

  private autosize() {
    this.input.style.height = "auto";
    this.input.style.height = Math.min(this.input.scrollHeight, 220) + "px";
  }

  /** Claude's own word on whether it is working (its session record), read each tick. */
  private claudeStatus: string | null = null;

  private working(): boolean {
    if (!this.host.running() || this.host.menu() || this.host.panel()) return false;
    if (this.claudeStatus === "busy") return true;
    if (this.claudeStatus) return false;
    return !!spinnerText(this.host.rows()) || performance.now() - this.host.lastOutput() < 1500;
  }

  private atBottom() { return this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 80; }
  private stick(force = false) {
    if (!force && !this.atBottom()) return;
    this.scroller.scrollTop = this.scroller.scrollHeight;
    requestAnimationFrame(() => (this.scroller.scrollTop = this.scroller.scrollHeight)); // after late layout (fonts, code)
  }

  private async tick(now = false) {
    if (!this.visible) return;
    if (now) clearTimeout(this.timer);
    if (!document.hidden && !this.reading) {
      this.reading = true;
      const pid = this.host.running() ? this.host.pid() : null;
      this.claudeStatus = pid ? await invoke<string | null>("claude_status", { pid }).catch(() => null) : null;
      try { await this.read(); } catch { /* the next tick tries again */ }
      this.reading = false;
      this.drawLive();
    }
    clearTimeout(this.timer);
    // Quick while something is expected (a stat of one file each time), gentle otherwise.
    const fast = performance.now() < this.fastUntil || this.working() || this.pending.some((p) => !p.done);
    this.timer = window.setTimeout(() => void this.tick(), fast ? 300 : 1500);
  }

  private async read(): Promise<void> {
    const src = this.host.running() || !this.src ? await invoke<Source | null>("chat_source", { pid: this.host.pid(), cwd: this.host.cwd() }) : this.src;
    if (!src) { if (!this.src) this.empty(); return; }
    if (!this.src || src.path !== this.src.path) { this.src = src; this.offset = 0; this.last = null; this.clear(); }
    const stick = this.atBottom() || this.offset === 0;
    const chunk = await invoke<Chunk>("chat_read", { path: src.path, from: this.offset, last: this.last });
    // Rewritten, or the conversation went back to an earlier message: read it again as it stands.
    if (chunk.reset) { this.offset = 0; this.last = null; this.clear(); return this.read(); }
    if (chunk.last) this.last = chunk.last;
    if (this.offset === 0 && chunk.partial) this.feed.append(el("div", "chat-note", "Earlier messages are in the terminal history."));
    const animate = this.offset > 0, before = this.feed.childElementCount;
    this.offset = chunk.next;
    for (const it of chunk.items) await this.add(it);
    // New lines arriving while you watch come in softly; a first load does not.
    if (animate) for (const n of [...this.feed.children].slice(before)) n.classList.add("enter");
    if (chunk.items.length) this.stick(stick);
  }

  private clear() {
    // Messages not yet in Claude's transcript stay at the end.
    this.feed.replaceChildren(...this.pending.filter((p) => !p.done).map((p) => p.el));
    this.tools.clear(); this.toolNames.clear();
    this.group = null;
  }

  private empty() {
    if (this.feed.childElementCount) return;
    this.feed.append(el("div", "chat-empty", this.host.running() ? "No messages yet. Write below to start." : "Claude is not running here. Send a message to start it."));
  }

  // ---------------------------------------------------------------- items

  private async add(it: Item) {
    this.feed.querySelector(".chat-empty")?.remove();
    if (it.k !== "tool" || !QUIET.has(it.name)) if (it.k !== "result") this.group = null;
    switch (it.k) {
      case "queued": this.settle(it.text, true); break;
      case "model": this.model = it.name; this.drawModel(); break;
      case "user": {
        this.settle(it.text, false);
        const b = el("div", "chat-user");
        b.textContent = it.text;
        void this.linkPaths(b);
        const edit = el("button", "chat-edit", "Edit");
        edit.title = "Go back to before this message and edit it (Claude's rewind)";
        const text = it.text;
        edit.addEventListener("click", (e) => { e.stopPropagation(); void this.editSent(b, text); });
        b.append(edit);
        if (it.images) b.append(el("span", "chat-chip", it.images === 1 ? "1 image" : `${it.images} images`));
        this.feed.append(b);
        break;
      }
      case "cmd": this.feed.append(el("div", "chat-cmd", it.text)); break;
      case "text": {
        const d = el("div", "chat-md md");
        d.innerHTML = await safeHtml(await marked.parse(it.text));
        neuterLinks(d, (url) => this.host.openUrl(url));
        void this.linkPaths(d);
        if (d.querySelector("pre")) void import("./codeblock").then((m) => m.dressCodeBlocks(d, (t) => void navigator.clipboard.writeText(t)));
        this.feed.append(d);
        break;
      }
      case "tool": this.addTool(it); break;
      case "result": this.addResult(it); break;
      case "end":
        if (it.ms && it.ms > 15000) this.feed.append(el("div", "chat-end", `Worked for ${seconds(it.ms)}`));
        break;
      case "compact": this.feed.append(el("div", "chat-note", "Conversation compacted. Earlier details were summarised.")); break;
    }
  }

  /**
   * Files mentioned in a message become links (click: preview, right-click: Reveal in Finder…):
   * code spans that look like a path (absolute, ~/ or relative to the project) and absolute or
   * ~/ paths in plain text. Only paths that exist are linked.
   */
  private async linkPaths(root: HTMLElement) {
    const found: { node: HTMLElement | Text; raw: string; line?: string; start?: number }[] = [];
    for (const c of root.querySelectorAll("code")) {
      if (c.closest("pre")) continue;
      const m = c.textContent?.trim().match(/^((?:~\/|\/|\.\/)?[\w@.+\-]+(?:\/[\w@.+\- ]+)*\/?[\w@.+\-]*\.?[\w-]*)(?::(\d+))?$/);
      if (m && (m[1].includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(m[1]))) found.push({ node: c, raw: m[1], line: m[2] });
    }
    // Plain text: '/quoted path with spaces', /abs/path or ~/path, up to whitespace or punctuation.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement?.closest("code, a, pre, .chat-link") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    const RE = /'((?:\/|~\/)[^'\n]+)'|((?:~\/|\/(?:Users|tmp|private|var|Volumes|Applications|opt)\/)[^\s'"`<>()\[\]]*[^\s'"`<>()\[\].,;:!?])/g;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      for (const m of (n.textContent ?? "").matchAll(RE)) found.push({ node: n as Text, raw: m[1] ?? m[2], start: m.index! + (m[1] ? 1 : 0) });
    }
    if (!found.length) return;
    const kinds = await invoke<number[]>("paths_exist", { paths: found.slice(0, 120).map((f) => this.abs(f.raw)) }).catch(() => [] as number[]);
    // Text nodes are split from the end so earlier offsets stay valid.
    found.slice(0, 120).map((f, i) => ({ ...f, ok: kinds[i] > 0 })).reverse().forEach((f) => {
      if (!f.ok) return;
      if (f.node instanceof HTMLElement) {
        f.node.dataset.path = f.raw; if (f.line) f.node.dataset.line = f.line;
        f.node.classList.add("chat-link");
        f.node.title = `${this.abs(f.raw)}\nClick to preview · right-click for Reveal in Finder`;
      } else {
        const t = f.node as Text;
        const after = t.splitText(f.start!);
        after.splitText(f.raw.length);
        const image = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp)$/i.test(f.raw) && !!root.closest(".chat-user, .chat-user-wrap");
        const span = el("span", "chat-link chat-path" + (image ? " chat-imgname" : ""), image ? f.raw.split("/").pop()! : f.raw);
        span.dataset.path = f.raw;
        if (image) void this.thumb(root, this.abs(f.raw));
        span.title = `${this.abs(f.raw)}\nClick to preview · right-click for Reveal in Finder`;
        after.replaceWith(span);
      }
    });
  }

  /** A small picture under your message for an image it names (read here, shown as a blob, never as a file URL). */
  private async thumb(bubble: HTMLElement, path: string) {
    const buf = await invoke<ArrayBuffer>("read_bytes", { path }).catch(() => null);
    if (!buf || buf.byteLength > 25 << 20) return;
    let strip = bubble.querySelector<HTMLElement>(".chat-thumbs");
    if (!strip) { strip = el("div", "chat-thumbs"); bubble.append(strip); }
    const img = el("img", "chat-thumb");
    const ext = path.split(".").pop()!.toLowerCase();
    img.src = URL.createObjectURL(new Blob([buf], { type: ext === "jpg" ? "image/jpeg" : `image/${ext}` }));
    img.title = path;
    img.dataset.path = path;
    strip.append(img);
  }

  private card(iconName: string, verb: string, subject: string, path = ""): { card: HTMLElement; head: HTMLElement; stat: HTMLElement } {
    const card = el("div", "chat-card");
    card.dataset.kind = iconName;
    const head = el("div", "chat-head");
    const subj = el("span", "chat-subj", subject);
    if (path) { subj.dataset.path = path; subj.classList.add("chat-link"); subj.title = `${path}\nClick to preview · right-click for more`; }
    const stat = el("span", "chat-stat");
    head.innerHTML = icon(iconName, 13);
    head.append(el("span", "chat-verb", verb), subj);
    if (path) {
      const r = el("button", "chat-reveal");
      r.innerHTML = icon("reveal", 12);
      r.title = "Reveal in Finder";
      r.dataset.reveal = path;
      head.append(r);
    }
    head.append(stat);
    card.append(head);
    return { card, head, stat };
  }

  private expandable(card: HTMLElement, head: HTMLElement, body: HTMLElement, open: boolean) {
    card.classList.add("can-open");
    card.classList.toggle("open", open);
    body.classList.add("chat-body");
    card.append(body);
    head.addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest("[data-path]")) card.classList.toggle("open"); });
  }

  private addTool(it: Extract<Item, { k: "tool" }>) {
    const i = it.input;
    const file = str(i.file_path) || str(i.notebook_path) || str(i.path);
    this.toolNames.set(it.id, it.name);
    if (QUIET.has(it.name)) {
      if (!this.group) {
        const g = el("div", "chat-card chat-group can-open");
        const head = el("div", "chat-head");
        const sum = el("span", "chat-verb");
        head.innerHTML = icon("file", 13);
        head.append(sum);
        const list = el("div", "chat-body chat-list");
        g.append(head, list);
        head.addEventListener("click", () => g.classList.toggle("open"));
        this.feed.append(g);
        this.group = { el: g, sum, list, n: 0, names: [] };
      }
      const g = this.group;
      g.n++;
      const row = el("div", "chat-row");
      if (it.name === "Read") {
        const s = el("span", "chat-link", file);
        s.dataset.path = file;
        row.append(el("span", "chat-verb", "Read"), s);
        g.names.push(base(file));
      } else {
        row.append(el("span", "chat-verb", it.name === "Grep" ? "Searched" : "Listed"), el("code", "", str(i.pattern) || file));
        g.names.push(str(i.pattern) || base(file));
      }
      g.list.append(row);
      this.tools.set(it.id, row);
      const reads = g.names.length;
      g.sum.innerHTML = `${reads === 1 ? "Looked at" : `Looked at ${reads} things`}<span class="chat-subj"> ${escapeHtml(g.names.slice(-3).join(", "))}${reads > 3 ? "…" : ""}</span>`;
      return;
    }
    let c;
    switch (it.name) {
      case "Edit": case "MultiEdit": c = this.card("file", "Edited", base(file), file); break;
      case "Write": c = this.card("newfile", "Wrote", base(file), file); break;
      case "Bash": {
        c = this.card("terminal", "Ran", str(i.command).split("\n")[0]);
        c.card.querySelector(".chat-subj")!.classList.add("mono");
        if (str(i.description)) c.head.title = str(i.description);
        break;
      }
      case "TodoWrite": {
        const todos = (i.todos as { content?: string; status?: string }[] | undefined) ?? [];
        c = this.card("todo", "Plan", `${todos.filter((t) => t.status === "completed").length} of ${todos.length} done`);
        const list = el("div", "chat-todos");
        for (const t of todos) list.append(el("div", `todo ${t.status ?? ""}`, t.content ?? ""));
        this.expandable(c.card, c.head, list, true);
        break;
      }
      case "WebFetch": c = this.card("open", "Read", str(i.url)); break;
      case "WebSearch": c = this.card("open", "Searched the web for", str(i.query)); break;
      case "Agent": case "Task": c = this.card("queue", "Agent", str(i.description) || str(i.subagent_type)); break;
      case "AskUserQuestion": {
        const qs = (i.questions as { question?: string }[] | undefined) ?? [];
        c = this.card("notes", "Asked you", qs.map((q) => q.question ?? "").filter(Boolean).join(" · "));
        break;
      }
      default: {
        const name = it.name.startsWith("mcp__") ? it.name.split("__").slice(2).join(" ") : it.name;
        const first = Object.values(i).find((v) => typeof v === "string") as string | undefined;
        c = this.card("run", name, first ? first.split("\n")[0].slice(0, 140) : "");
      }
    }
    c.stat.textContent = "…";
    this.feed.append(c.card);
    this.tools.set(it.id, c.card);
  }

  private addResult(it: Extract<Item, { k: "result" }>) {
    const card = this.tools.get(it.id);
    if (!card) return;
    const name = this.toolNames.get(it.id) ?? "";
    if (card.classList.contains("chat-row")) { if (it.err) card.classList.add("failed"); return; }
    if (name === "AskUserQuestion") {
      // "User has answered your questions: "Which color?"="Green". …" → the answers.
      const ans = [...it.text.matchAll(/"([^"]*)"\s*=\s*"([^"]*)"/g)].map((x) => x[2]);
      const stat = card.querySelector<HTMLElement>(".chat-stat")!;
      stat.textContent = ans.length ? "You: " + ans.join(" · ") : it.err ? "No answer" : "";
      card.classList.add("chat-answered");
      return;
    }
    const head = card.querySelector<HTMLElement>(".chat-head")!;
    const stat = card.querySelector<HTMLElement>(".chat-stat")!;
    stat.textContent = "";
    if (it.err) { stat.textContent = "failed"; card.classList.add("failed"); }
    if (it.patch?.length) {
      const lines = it.patch.flatMap((h) => h.lines);
      const add = lines.filter((l) => l.startsWith("+")).length, del = lines.filter((l) => l.startsWith("-")).length;
      stat.innerHTML = `<span class="add">+${add}</span> <span class="del">−${del}</span>`;
      const body = el("div", "chat-diff");
      for (const h of it.patch) {
        let o = h.old, n = h.new;
        for (const l of h.lines) {
          const kind = l[0] === "+" ? "p" : l[0] === "-" ? "m" : "";
          const row = el("div", kind);
          const ln = el("span", "ln", String(kind === "m" ? o : n));
          row.dataset.path = it.file ?? ""; row.dataset.line = String(n);
          row.append(ln, document.createTextNode(l));
          body.append(row);
          if (kind !== "p") o++;
          if (kind !== "m") n++;
        }
        body.append(el("div", "gap"));
      }
      this.expandable(card, head, body, false);
    } else if (it.created) {
      stat.innerHTML = `<span class="add">+${it.total ?? it.created.length}</span>`;
      const body = el("div", "chat-diff");
      it.created.forEach((l, k) => { const r = el("div", "p"); r.append(el("span", "ln", String(k + 1)), document.createTextNode(l)); body.append(r); });
      this.expandable(card, head, body, false);
    } else if (name === "Bash" || it.err || (name !== "TodoWrite" && name !== "AskUserQuestion" && it.text.trim() && !it.text.startsWith("The file "))) {
      const text = it.text.replace(/\s+$/, "");
      if (!text) { if (name === "Bash") stat.textContent ||= "done"; return; }
      const body = el("pre", "chat-out", text);
      if (name === "Bash" && !it.err) {
        const tail = text.split("\n").filter((l) => l.trim()).pop() ?? "";
        // Only a line that sums up the run (tests, counts, done) earns a place next to the command.
        stat.textContent = tail.length < 40 && /\b(pass(ed)?|fail(ed|ures?)?|errors?|ok|done|success|saved|wrote|created|\d+ (tests?|files?|rows?|lines?))\b|✓|✗/i.test(tail) ? tail : "";
      }
      this.expandable(card, head, body, it.err && text.length < 1500);
    }
  }

  // ---------------------------------------------------------------- live state: working, menus

  private drawLive() {
    const menu = this.host.running() ? this.host.menu() : null;
    if (this.rewinding && !menu && !this.host.rows(45).some((l) => /restore the code and\/or conversation/i.test(l))) void this.afterRewind();
    const panel = this.host.running() && !menu ? this.host.panel() : null;
    const working = this.working();
    this.planBtn.classList.toggle("on", this.host.running() && this.planOn());
    this.modelBtn.classList.toggle("hidden", !this.model);
    const spin = working ? spinnerText(this.host.rows()) : "";
    if (working) this.fastUntil = Math.max(this.fastUntil, performance.now() + 3000);
    this.stopBtn.classList.toggle("on", working || !!menu);
    this.state.className = "chat-state" + (menu ? " asking" : working ? " busy" : "");
    if (!this.state.textContent?.startsWith("Answer") || !menu)
      // While Claude works, the line in the conversation says so; the box does not repeat it.
      this.state.textContent = menu ? "Waiting for you" : working ? "" : this.host.running() ? "" : "Claude is not running";
    const sig = menu ? JSON.stringify(menu) : panel ? "panel:" + panel.lines.join("\n") : working ? "busy:" + spin : "";
    if (sig === this.menuSig) return;
    const wasBottom = this.atBottom();
    this.menuSig = sig;
    this.live.replaceChildren();
    if (menu) this.live.append(this.menuCard(menu));
    else if (panel) this.live.append(this.panelCard(panel));
    else if (working) this.live.append(el("div", "chat-working", spin || "Claude is working…"));
    if (wasBottom) this.stick(true);
  }

  /** What a command shows in Claude's terminal (/usage, /model…), mirrored while it is open. */
  private panelCard(p: ScreenPanel): HTMLElement {
    const box = el("div", "chat-card chat-panel");
    box.append(el("pre", "chat-out", p.lines.join("\n")));
    const bar = el("div", "chat-panel-bar");
    bar.append(el("span", "chat-panel-keys", p.footer));
    const close = el("button", "", "Close (Esc)");
    close.addEventListener("click", () => { this.host.keys("\x1b"); this.menuSig = "x"; this.fastUntil = performance.now() + 3000; });
    const term = el("button", "", "Show terminal");
    term.addEventListener("click", () => this.host.showTerminal());
    bar.append(close, term);
    box.append(bar);
    return box;
  }

  private menuCard(m: ScreenMenu): HTMLElement {
    const box = el("div", "chat-ask");
    const rewind = this.rewinding && m.options.some((o) => /^restore conversation|never mind/i.test(o.label));
    box.append(el("div", "chat-ask-q", rewind ? "Go back to before this message?" : m.question || "Claude is waiting for your choice"));
    const detail = m.detail.map((l) => l.trim()).filter(Boolean);
    if (detail.length) box.append(el("pre", "chat-ask-detail", detail.join("\n")));
    const btns = el("div", "chat-ask-opts");
    const free = freeTextOption(m);
    if (free >= 0) box.append(el("div", "chat-ask-hint", "Pick an answer, or write your own below and press Enter."));
    m.options.forEach((o, k) => {
      const b = el("button", o.picked ? "pri" : "", k === free ? "Write my own answer…" : o.label);
      if (k === free) {
        b.addEventListener("click", () => {
          this.input.placeholder = "Your answer to Claude's question…";
          this.input.focus();
        });
        btns.append(b);
        return;
      }
      b.addEventListener("click", () => {
        btns.querySelectorAll("button").forEach((x) => (x.disabled = true));
        // Move the menu's cursor there and press Enter, one key at a time so none is merged.
        const choose = (menu: ScreenMenu) => menuKeys(menu, k).forEach((key, i) => setTimeout(() => this.host.keys(key), i * 80));
        choose(m);
        this.menuSig = "x";
        this.fastUntil = performance.now() + 8000;
        // A menu that just appeared may not take keys yet: if the same menu is still there, choose again
        // (from where its cursor is now, so the moves are not doubled).
        const same = (x: ScreenMenu | null) => !!x && x.question === m.question && x.options.map((o) => o.label).join("|") === m.options.map((o) => o.label).join("|");
        setTimeout(() => { const now = this.host.running() ? this.host.menu() : null; if (same(now)) choose(now!); }, 1500);
      });
      btns.append(b);
    });
    const term = el("button", "chat-ask-term", "Answer in the terminal");
    term.addEventListener("click", () => this.host.showTerminal());
    btns.append(term);
    box.append(btns);
    return box;
  }
}
