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
import type { ScreenMenu } from "./reply";

type Item =
  | { k: "user"; text: string; images: number; ts?: string }
  | { k: "cmd"; text: string }
  | { k: "text"; text: string }
  | { k: "tool"; id: string; name: string; input: Record<string, unknown> }
  | { k: "result"; id: string; err: boolean; text: string; patch?: { old: number; new: number; lines: string[] }[]; created?: string[]; total?: number; file?: string }
  | { k: "end"; ms: number | null }
  | { k: "compact" };

interface Chunk { items: Item[]; next: number; partial: boolean; reset: boolean }
interface Source { session: string; path: string }

export interface ChatHost {
  /** Claude is the foreground process of the terminal. */
  running(): boolean;
  /** Claude's process id, to find its session. */
  pid(): number | null;
  cwd(): string;
  /** Last terminal output, performance.now() time: Claude redraws its spinner while it works. */
  lastOutput(): number;
  menu(): ScreenMenu | null;
  send(text: string): void;
  keys(data: string): void;
  start(): void;
  openFile(path: string, line?: number): void;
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
  private state = el("span", "chat-state");
  private src: Source | null = null;
  private offset = 0;
  private timer = 0;
  private visible = false;
  private reading = false;
  private tools = new Map<string, HTMLElement>();
  private toolNames = new Map<string, string>();
  private group: { el: HTMLElement; sum: HTMLElement; list: HTMLElement; n: number; names: string[] } | null = null;
  private menuSig = "";

  constructor(private host: ChatHost) {
    this.scroller.append(this.feed, this.live);
    const composer = el("div", "chat-composer");
    this.input.rows = 1;
    this.input.placeholder = "Message Claude…  / for commands, paste images or drop files";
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
    const bar = el("div", "chat-bar");
    bar.append(this.state, this.stopBtn, sendBtn);
    composer.append(this.input, bar);
    this.el.append(this.scroller, composer);
    this.el.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-path]");
      if (a) { e.preventDefault(); this.host.openFile(a.dataset.path!, Number(a.dataset.line ?? 0)); }
    });
  }

  focus() { this.input.focus(); }

  show(on: boolean) {
    this.visible = on;
    clearTimeout(this.timer);
    if (on) void this.tick();
  }

  dispose() { this.visible = false; clearTimeout(this.timer); this.el.remove(); }

  private submit() {
    const text = this.input.value.trim();
    if (!text) return;
    if (!this.host.running()) { this.host.start(); setTimeout(() => this.host.send(text), 2500); }
    else this.host.send(text);
    this.input.value = "";
    this.autosize();
    this.stick(true);
  }

  private autosize() {
    this.input.style.height = "auto";
    this.input.style.height = Math.min(this.input.scrollHeight, 220) + "px";
  }

  private working(): boolean {
    return this.host.running() && performance.now() - this.host.lastOutput() < 1500 && !this.host.menu();
  }

  private atBottom() { return this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 80; }
  private stick(force = false) {
    if (!force && !this.atBottom()) return;
    this.scroller.scrollTop = this.scroller.scrollHeight;
    requestAnimationFrame(() => (this.scroller.scrollTop = this.scroller.scrollHeight)); // after late layout (fonts, code)
  }

  private async tick() {
    if (!this.visible) return;
    if (!document.hidden && !this.reading) {
      this.reading = true;
      try { await this.read(); } catch { /* the next tick tries again */ }
      this.reading = false;
      this.drawLive();
    }
    this.timer = window.setTimeout(() => void this.tick(), this.working() ? 900 : 1800);
  }

  private async read() {
    const src = this.host.running() || !this.src ? await invoke<Source | null>("chat_source", { pid: this.host.pid(), cwd: this.host.cwd() }) : this.src;
    if (!src) { if (!this.src) this.empty(); return; }
    if (!this.src || src.path !== this.src.path) { this.src = src; this.offset = 0; this.clear(); }
    const stick = this.atBottom() || this.offset === 0;
    const chunk = await invoke<Chunk>("chat_read", { path: src.path, from: this.offset });
    if (chunk.reset) { this.offset = 0; this.clear(); return; }
    if (this.offset === 0 && chunk.partial) this.feed.append(el("div", "chat-note", "Earlier messages are in the terminal history."));
    this.offset = chunk.next;
    for (const it of chunk.items) await this.add(it);
    if (chunk.items.length) this.stick(stick);
  }

  private clear() {
    this.feed.replaceChildren();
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
      case "user": {
        const b = el("div", "chat-user");
        b.textContent = it.text;
        if (it.images) b.append(el("span", "chat-chip", it.images === 1 ? "1 image" : `${it.images} images`));
        this.feed.append(b);
        break;
      }
      case "cmd": this.feed.append(el("div", "chat-cmd", it.text)); break;
      case "text": {
        const d = el("div", "chat-md md");
        d.innerHTML = await safeHtml(await marked.parse(it.text));
        neuterLinks(d, (url) => this.host.openUrl(url));
        this.linkPaths(d);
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

  /** Inline code that is an absolute path opens in the preview. */
  private linkPaths(root: HTMLElement) {
    for (const c of root.querySelectorAll("code")) {
      if (c.closest("pre")) continue;
      const m = c.textContent?.match(/^(\/[^\s:]+|~\/[^\s:]+)(?::(\d+))?$/);
      if (!m) continue;
      c.dataset.path = m[1]; if (m[2]) c.dataset.line = m[2];
      c.classList.add("chat-link");
    }
  }

  private card(iconName: string, verb: string, subject: string, path = ""): { card: HTMLElement; head: HTMLElement; stat: HTMLElement } {
    const card = el("div", "chat-card");
    const head = el("div", "chat-head");
    const subj = el("span", "chat-subj", subject);
    if (path) { subj.dataset.path = path; subj.classList.add("chat-link"); subj.title = path; }
    const stat = el("span", "chat-stat");
    head.innerHTML = icon(iconName, 13);
    head.append(el("span", "chat-verb", verb), subj, stat);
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
      case "AskUserQuestion": c = this.card("notes", "Asked you", ""); break;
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
      this.expandable(card, head, body, lines.length <= 24);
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
        stat.textContent = tail.length < 48 ? tail : "";
      }
      this.expandable(card, head, body, it.err && text.length < 1500);
    }
  }

  // ---------------------------------------------------------------- live state: working, menus

  private drawLive() {
    const menu = this.host.running() ? this.host.menu() : null;
    const working = this.working();
    this.stopBtn.classList.toggle("on", working || !!menu);
    this.state.className = "chat-state" + (menu ? " asking" : working ? " busy" : "");
    this.state.textContent = menu ? "Waiting for you" : working ? "Working" : this.host.running() ? "" : "Claude is not running";
    const sig = menu ? JSON.stringify(menu) : working ? "busy" : "";
    if (sig === this.menuSig) return;
    const wasBottom = this.atBottom();
    this.menuSig = sig;
    this.live.replaceChildren();
    if (menu) this.live.append(this.menuCard(menu));
    else if (working) this.live.append(el("div", "chat-working", "Claude is working…"));
    if (wasBottom) this.stick(true);
  }

  private menuCard(m: ScreenMenu): HTMLElement {
    const box = el("div", "chat-ask");
    box.append(el("div", "chat-ask-q", m.question || "Claude is waiting for your choice"));
    const detail = m.detail.map((l) => l.trim()).filter(Boolean);
    if (detail.length) box.append(el("pre", "chat-ask-detail", detail.join("\n")));
    const btns = el("div", "chat-ask-opts");
    m.options.forEach((o, k) => {
      const b = el("button", k === 0 ? "pri" : "", o.label);
      b.title = `Press ${o.n}`;
      b.addEventListener("click", () => { this.host.keys(o.n); this.menuSig = "x"; });
      btns.append(b);
    });
    const term = el("button", "chat-ask-term", "Answer in the terminal");
    term.addEventListener("click", () => this.host.showTerminal());
    btns.append(term);
    box.append(btns);
    return box;
  }
}
