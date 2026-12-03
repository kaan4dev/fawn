/**
 * To-dos, kept in the "Fawn" list of Apple Reminders so they sync to the iPhone. Reminders is
 * the only store; a to-do belongs to a project when its title starts with "<project>: ".
 */
import { invoke } from "@tauri-apps/api/core";
import type { Tabs } from "./tabs";
import { newTasks } from "./tabs";
import { icon } from "./icons";
import { acceptFiles } from "./attachfield";

export interface Todo { id: string; title: string; due: number; added: number; done: number }

/** "datahub-dev: check the ETL" → project "datahub-dev" when such a project exists. */
export function splitTitle(title: string, projects: string[]): { project: string | null; text: string } {
  const m = title.match(/^([^:\n]{1,80}):\s+([\s\S]+)$/);
  const name = m && projects.find((p) => p.toLowerCase() === m[1].trim().toLowerCase());
  return name ? { project: name, text: m![2].trim() } : { project: null, text: title };
}

const rem = (op: string, ...args: string[]) => invoke<string>("reminders", { op, args });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function when(ms: number): string {
  const dt = new Date(ms), now = new Date();
  const time = dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (dt.toDateString() === now.toDateString()) return `today ${time}`;
  if (dt.toDateString() === tomorrow.toDateString()) return `tomorrow ${time}`;
  return `${dt.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

/** A due preset → ms since the epoch (0: none). */
export function dueAt(preset: string, now = new Date()): number {
  const d = new Date(now);
  const at = (h: number) => { d.setHours(h, 0, 0, 0); return d.getTime(); };
  switch (preset) {
    case "1h": return now.getTime() + 3600_000;
    case "eve": return now.getHours() < 18 ? at(18) : (d.setDate(d.getDate() + 1), at(18));
    case "tom": d.setDate(d.getDate() + 1); return at(9);
    case "mon": d.setDate(d.getDate() + (((8 - d.getDay()) % 7) || 7)); return at(9);
    default: return 0;
  }
}

/** Build the panel into `host`; returns a redraw function for project switches. */
export function buildTodos(host: HTMLElement, tabs: Tabs): () => void {
  host.classList.add("todos");
  let items: Todo[] = [];
  let error = "";
  let loaded = false;
  let editing = false;

  // Composer: stays across redraws so typing is never interrupted.
  const composer = el("div", "tcompose");
  const input = el("input");
  input.setAttribute("aria-label", "New to-do");
  acceptFiles(input);
  // Presets instead of a date field: WebKit's empty date field shows today's date as if set.
  const due = el("select");
  due.title = "Due date: Reminders notifies you on your iPhone and Mac at that time";
  for (const [v, label] of [["", "No due date"], ["1h", "In 1 hour"], ["eve", "This evening"], ["tom", "Tomorrow morning"], ["mon", "Next Monday"]])
    due.appendChild(Object.assign(el("option", "", label), { value: v }));
  const add = el("button", "pbtn primary", "Add");
  composer.append(input, due, add);
  const body = el("div", "tbody");
  const foot = el("p", "tfoot", "Synced with the Fawn list in Reminders, so they are on your iPhone too. Tick them off anywhere.");
  host.append(composer, body, foot);

  const load = async () => {
    try { items = JSON.parse(await rem("list")); error = ""; }
    catch (e) { error = String(e); }
    loaded = true;
    draw();
  };
  const act = async (p: Promise<unknown>) => {
    try { await p; } catch (e) { error = String(e); }
    await load();
  };

  const addTodo = async () => {
    const text = input.value.trim();
    if (!text) return;
    const ws = tabs.activeWs;
    const title = ws.name === "Home" ? text : `${ws.name}: ${text}`;
    const at = dueAt(due.value);
    input.value = ""; due.value = "";
    items.push({ id: "", title, due: at, added: Date.now(), done: 0 });
    draw();
    await act(rem("add", title, String(at || 0)));
    input.focus();
  };
  add.onclick = () => void addTodo();
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void addTodo(); } });

  const row = (t: Todo, projects: string[], showProject: boolean) => {
    const { project, text } = splitTitle(t.title, projects);
    const li = el("li", t.done ? "done" : "");
    const box = el("input");
    box.type = "checkbox";
    box.checked = !!t.done;
    box.disabled = !t.id;
    box.setAttribute("aria-label", t.done ? "Mark as not done" : "Mark as done");
    box.onchange = () => { t.done = box.checked ? Date.now() : 0; draw(); void act(rem("done", t.id, box.checked ? "1" : "0")); };
    const main = el("div", "tmain");
    const label = el("span", "ttext", text);
    label.title = "Double-click to edit";
    label.ondblclick = () => {
      if (!t.id) return;
      editing = true;
      const ed = el("input", "tedit");
      ed.value = text;
      label.replaceWith(ed);
      ed.focus(); ed.select();
      let finished = false;
      const finish = (save: boolean) => {
        if (finished) return;
        finished = true; editing = false;
        const v = ed.value.trim();
        if (save && v && v !== text) { t.title = project ? `${project}: ${v}` : v; draw(); void act(rem("rename", t.id, t.title)); }
        else draw();
      };
      ed.onkeydown = (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); };
      ed.onblur = () => finish(true);
    };
    main.appendChild(label);
    const meta: string[] = [];
    if (showProject && project) meta.push(project);
    if (t.done > 1) meta.push(`Done ${when(t.done)}`);
    else if (t.due) meta.push(t.due < Date.now() ? `Overdue since ${when(t.due)}` : `Due ${when(t.due)}`);
    if (meta.length) main.appendChild(el("span", "tmeta" + (!t.done && t.due && t.due < Date.now() ? " late" : ""), meta.join(", ")));
    li.append(box, main);
    if (t.id && !t.done) {
      const tab = tabs.active;
      if (tab) {
        const q = el("button", "tact", "Queue");
        q.title = `Add to the task queue of ${tabs.title(tab)} in ${tab.ws.name}`;
        q.onclick = () => {
          if (tab.queue && tab.queue.done < tab.queue.items.length) tab.queue.items.push(...newTasks([text]));
          else tab.queue = { items: newTasks([text]), done: 0, running: false };
          tabs.save(); tabs.onChange();
          q.textContent = "Queued";
          q.disabled = true;
        };
        li.appendChild(q);
      }
    }
    if (t.id) {
      const rm = el("button", "tact trm");
      rm.title = "Delete this to-do";
      rm.innerHTML = icon("close", 12);
      rm.onclick = () => { items = items.filter((x) => x !== t); draw(); void act(rem("delete", t.id)); };
      li.appendChild(rm);
    }
    return li;
  };

  const draw = () => {
    if (editing) return;
    const ws = tabs.activeWs;
    input.placeholder = ws.name === "Home" ? "Add a to-do" : `Add a to-do for ${ws.name}`;
    body.replaceChildren();
    if (error) {
      const box = el("div", "terror");
      const retry = el("button", "pbtn", "Try Again");
      retry.onclick = () => { error = ""; void load(); };
      box.append(el("p", "", error), retry);
      body.appendChild(box);
    }
    if (!loaded) { body.appendChild(el("p", "odim", "Reading Reminders…")); return; }
    const projects = tabs.workspaces.map((w) => w.name);
    const open = items.filter((t) => !t.done).sort((a, b) => (a.due || Infinity) - (b.due || Infinity) || a.added - b.added);
    const groups = new Map<string, Todo[]>();
    for (const t of open) {
      const p = splitTitle(t.title, projects).project ?? "";
      groups.set(p, [...(groups.get(p) ?? []), t]);
    }
    const order = [ws.name, ...[...groups.keys()].filter((k) => k && k !== ws.name).sort(), ""];
    let any = false;
    for (const name of order) {
      const list = groups.get(name);
      if (!list?.length) continue;
      any = true;
      body.appendChild(el("h4", "tgroup", name === "" ? "No project" : name === ws.name ? `${name} (this project)` : name));
      const ul = el("ul", "tlist");
      for (const t of list) ul.appendChild(row(t, projects, false));
      body.appendChild(ul);
    }
    if (!any) {
      body.appendChild(el("p", "tlead", "Nothing to do."));
      body.appendChild(el("p", "odim", "Add a to-do above, or add one to the Fawn list in Reminders on your iPhone. A to-do added here starts with the project's name, like “ford: check the ETL”, so it shows under that project."));
    }
    const done = items.filter((t) => t.done).sort((a, b) => b.done - a.done);
    if (done.length) {
      const det = el("details", "tdone");
      det.appendChild(el("summary", "", `Done in the last 7 days (${done.length})`));
      const ul = el("ul", "tlist");
      for (const t of done) ul.appendChild(row(t, projects, true));
      det.appendChild(ul);
      body.appendChild(det);
    }
  };

  draw();
  void load();
  input.focus();
  // Changes made on the iPhone or in Reminders show up within half a minute.
  const timer = setInterval(() => {
    if (!host.isConnected) return clearInterval(timer);
    if (!document.hidden && !editing && document.activeElement !== input) void load();
  }, 30000);
  return () => { if (host.isConnected) draw(); };
}
