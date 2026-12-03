/**
 * What runs inside Fawn's terminals and how much memory it takes: agents, their background
 * shells, dev servers. Opened on demand (⌘K › Running Processes), never on screen otherwise.
 */
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import type { Tabs } from "./tabs";

export interface Proc { pty: number; pid: number; depth: number; mb: number; secs: number; command: string }
export interface Procs { rows: Proc[]; free_pct: number; swap_mb: number; total_mb: number }

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export const size = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
export function age(secs: number): string {
  if (secs < 60) return `${secs} s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} days`;
}

/** "node /Users/x/proj/node_modules/.bin/vite --port 5173" → name "vite", rest "--port 5173". */
export function describe(command: string): { name: string; rest: string } {
  const parts = command.split(" ");
  let i = 0;
  // Interpreters: name the script they run.
  if (/(^|\/)(node|python[\d.]*|bun|deno|ruby|bash|sh|zsh)$/.test(parts[0]) && parts[1] && !parts[1].startsWith("-")) i = 1;
  const base = (parts[i] ?? "").split("/").pop() || parts[i] || command;
  return { name: base.replace(/^-/, ""), rest: parts.slice(i + 1).join(" ") };
}

export function buildProcs(host: HTMLElement, tabs: Tabs) {
  host.classList.add("procs");
  const head = el("div", "pchead");
  const body = el("div", "pcbody");
  host.append(head, body);
  let busy = false;

  const draw = (p: Procs) => {
    const ours = p.rows.reduce((n, r) => n + r.mb, 0);
    head.replaceChildren(
      el("span", "pcmem" + (p.free_pct >= 0 && p.free_pct < 15 ? " low" : ""), p.free_pct >= 0 ? `${p.free_pct}% of ${size(p.total_mb)} memory free` : `${size(p.total_mb)} memory`),
      el("span", "pcdim", `swap ${size(p.swap_mb)} in use, Fawn's terminals ${size(ours)}`),
    );
    body.replaceChildren();
    for (const t of tabs.tabs) {
      const rows = p.rows.filter((r) => r.pty === t.ptyId);
      if (rows.length <= 1) continue; // only the idle shell
      const total = rows.reduce((n, r) => n + r.mb, 0);
      const sec = el("section", "pcsec");
      const h = el("h4", "", `${t.ws.name}, ${tabs.title(t)}`);
      h.appendChild(el("span", "pcdim", size(total)));
      sec.appendChild(h);
      const ul = el("ul", "pclist");
      for (const r of rows.filter((r) => r.depth > 0)) {
        const { name, rest } = describe(r.command);
        const li = el("li");
        li.style.paddingLeft = `${10 + (r.depth - 1) * 16}px`;
        const label = el("div", "pcname");
        label.append(el("span", "", name), el("span", "pcdim", rest));
        label.title = r.command;
        li.append(label, el("span", "pcnum", size(r.mb)), el("span", "pcnum pcdim", age(r.secs)));
        const stop = el("button", "pbtn quiet", "Stop");
        stop.title = `Stop ${name} (process ${r.pid}). ⌥-click to force it.`;
        stop.onclick = async (e) => {
          const agent = /^(claude|codex)$/.test(name) || r.depth === 1 && /claude|codex/.test(r.command);
          if (agent && !(await ask(`This ends the ${name} session in this terminal. Its conversation is saved and can be continued.`, { title: `Stop ${name}?`, okLabel: "Stop", cancelLabel: "Cancel" }))) return;
          await invoke("process_stop", { pid: r.pid, force: e.altKey }).catch((err) => { stop.textContent = "Failed"; stop.title = String(err); });
          setTimeout(() => void load(), 600);
        };
        li.appendChild(stop);
        ul.appendChild(li);
      }
      sec.appendChild(ul);
      body.appendChild(sec);
    }
    if (!body.childElementCount) body.appendChild(el("p", "odim", "Nothing is running in Fawn's terminals besides their shells."));
  };

  const load = async () => {
    if (busy) return;
    busy = true;
    try { draw(await invoke<Procs>("processes")); } catch (e) { body.replaceChildren(el("p", "odim", `Could not list processes: ${e}`)); }
    finally { busy = false; }
  };
  void load();
  const timer = setInterval(() => {
    if (!host.isConnected) return clearInterval(timer);
    if (!document.hidden) void load();
  }, 3000);
}
