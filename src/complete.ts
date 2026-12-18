/**
 * Completion in the chat's message box: "/" at the start lists commands (the project's, yours,
 * skills and Claude's own), "@" anywhere finds a file of the project and writes @path. ↑↓ move,
 * Enter or Tab picks, Esc closes. Reads lists only; nothing runs until the message is sent.
 */
import { invoke } from "@tauri-apps/api/core";
import { rankFiles } from "./phonelib";

interface Cmd { name: string; description: string; source: string }
interface Item { label: string; detail: string; insert: string }

/** Claude Code's own commands most people use, with what they do. */
export const BUILTIN: [string, string][] = [
  ["clear", "Start a new conversation"], ["compact", "Summarise the conversation to free context"],
  ["context", "Show how full the context is"], ["usage", "Show plan usage"], ["cost", "Show this session's cost"],
  ["model", "Choose the model"], ["resume", "Resume an earlier conversation"], ["rewind", "Go back to an earlier message"],
  ["review", "Review a pull request"], ["init", "Write a CLAUDE.md for this project"], ["memory", "Edit memory files"],
  ["config", "Open settings"], ["status", "Show version, model and account"], ["permissions", "Allow or deny tools"],
  ["agents", "Manage agents"], ["mcp", "Manage MCP servers"], ["hooks", "Manage hooks"], ["add-dir", "Add a working folder"],
  ["export", "Export the conversation"], ["doctor", "Check the installation"], ["help", "Show help"],
];

/** The token being completed: "/" only at the very start, "@" after a space or at the start. */
export function tokenAt(text: string, caret: number): { kind: "/" | "@"; query: string; from: number } | null {
  const before = text.slice(0, caret);
  const slash = before.match(/^\/([\w:.-]*)$/);
  if (slash) return { kind: "/", query: slash[1], from: 0 };
  const at = before.match(/(^|\s)@([^\s@]*)$/);
  if (at) return { kind: "@", query: at[2], from: caret - at[2].length - 1 };
  return null;
}

export function rankCommands(list: Cmd[], query: string, limit = 12): Cmd[] {
  const q = query.toLowerCase();
  const score = (c: Cmd) => {
    const n = c.name.toLowerCase();
    if (!q) return c.source === "builtin" ? 2 : 0;
    if (n.startsWith(q)) return 0;
    if (n.split(/[:-]/).some((p) => p.startsWith(q))) return 1;
    if (n.includes(q)) return 2;
    if (c.description.toLowerCase().includes(q)) return 3;
    return 9;
  };
  return list.map((c) => [score(c), c] as const).filter(([s]) => s < 9).sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).slice(0, limit).map(([, c]) => c);
}

export class Completer {
  readonly el = document.createElement("div");
  private items: Item[] = [];
  private sel = 0;
  private token: ReturnType<typeof tokenAt> = null;
  private cmds: { root: string; list: Cmd[] } | null = null;
  private files: { root: string; at: number; list: string[] } | null = null;
  private seq = 0;

  constructor(private input: HTMLTextAreaElement, private root: () => string, private slash = true) {
    this.el.className = "chat-complete hidden";
    this.el.addEventListener("mousedown", (e) => e.preventDefault());
    input.addEventListener("input", () => void this.update());
    input.addEventListener("click", () => void this.update());
    input.addEventListener("blur", () => this.close());
    // Runs before the chat's own Enter handler (capture), so Enter picks instead of sending.
    input.addEventListener("keydown", (e) => {
      if (!this.open) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); e.stopImmediatePropagation(); this.move(e.key === "ArrowDown" ? 1 : -1); }
      else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); e.stopImmediatePropagation(); this.pick(this.sel); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); this.close(); }
    }, true);
  }

  get open() { return !this.el.classList.contains("hidden") && this.items.length > 0; }

  close() { this.el.classList.add("hidden"); this.items = []; this.token = null; }

  private async update() {
    const my = ++this.seq;
    const tok = tokenAt(this.input.value, this.input.selectionStart ?? this.input.value.length);
    if (!tok || (tok.kind === "/" && !this.slash)) return this.close();
    const root = this.root();
    let items: Item[];
    if (tok.kind === "/") {
      if (!this.cmds || this.cmds.root !== root) {
        const found = await invoke<Cmd[]>("claude_commands", { root }).catch(() => [] as Cmd[]);
        this.cmds = { root, list: [...found, ...BUILTIN.filter(([n]) => !found.some((f) => f.name === n)).map(([name, description]) => ({ name, description, source: "builtin" }))] };
      }
      items = rankCommands(this.cmds.list, tok.query).map((c) => ({ label: "/" + c.name, detail: c.description || (c.source === "skill" ? "Skill" : ""), insert: "/" + c.name + " " }));
    } else {
      if (!this.files || this.files.root !== root || Date.now() - this.files.at > 30000) {
        const all = await invoke<string[]>("list_files", { root }).catch(() => [] as string[]);
        this.files = { root, at: Date.now(), list: all.map((p) => (p.startsWith(root + "/") ? p.slice(root.length + 1) : p)) };
      }
      const rels = this.files.list;
      const hits = tok.query ? rankFiles(rels, tok.query, 12) : rels.slice(0, 12);
      items = hits.map((r) => ({ label: r.split("/").pop()!, detail: r.includes("/") ? r.slice(0, r.lastIndexOf("/")) : "", insert: "@" + (/\s/.test(r) ? `"${r}"` : r) + " " }));
    }
    if (my !== this.seq) return;
    this.token = tok;
    this.items = items;
    this.sel = 0;
    this.draw();
  }

  private draw() {
    if (!this.items.length) { this.el.classList.add("hidden"); return; }
    this.el.replaceChildren(...this.items.map((it, i) => {
      const row = document.createElement("div");
      row.className = "cc-row" + (i === this.sel ? " sel" : "");
      const a = document.createElement("span"); a.className = "cc-label"; a.textContent = it.label;
      const b = document.createElement("span"); b.className = "cc-detail"; b.textContent = it.detail;
      row.append(a, b);
      row.addEventListener("click", () => this.pick(i));
      return row;
    }));
    this.el.classList.remove("hidden");
  }

  private move(d: number) {
    this.sel = (this.sel + d + this.items.length) % this.items.length;
    this.draw();
    this.el.children[this.sel]?.scrollIntoView({ block: "nearest" });
  }

  private pick(i: number) {
    const it = this.items[i], tok = this.token;
    if (!it || !tok) return;
    const caret = this.input.selectionStart ?? this.input.value.length;
    const v = this.input.value;
    this.input.value = v.slice(0, tok.from) + it.insert + v.slice(caret).replace(/^\S*/, "").replace(/^ /, "");
    const pos = tok.from + it.insert.length;
    this.input.setSelectionRange(pos, pos);
    this.close();
    this.input.dispatchEvent(new Event("input"));
    this.input.focus();
  }
}
