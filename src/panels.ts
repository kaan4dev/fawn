/**
 * Panels shown in the preview: project overview, git review, the prompt library,
 * and search everywhere (⌘⇧F). Kept out of main.ts; everything they need comes in `deps`.
 */
import { invoke } from "@tauri-apps/api/core";
import { ask, message, open as pickFile } from "@tauri-apps/plugin-dialog";
import { Tabs, Workspace, Tab, Task, pretty, tilde, newTasks } from "./tabs";
import * as palette from "./palette";
import { settings } from "./settings";
import { icon } from "./icons";
import { acceptFiles } from "./attachfield";
import { parsePrompts, fillPrompt, promptVars, openTasks } from "./promptlib";
import { firstAt, nextAt, describe as describeWhen, type Repeat } from "./schedulelib";

interface Deps {
  tabs: Tabs;
  addProject: (root: string) => void;
  showCustom: (key: string, title: string, tip: string, build: (host: HTMLElement, alive: () => boolean) => void | Promise<void>) => void;
  showTextEditor: (key: string, title: string, tip: string, text: string, onSave: (t: string) => void) => void;
  open: (target: string, line?: number) => void;
  servers: () => { port: number; command: string; pid: number }[];
  ago: (ms: number) => string;
  /** The file has edits in Fawn's editor that are not saved yet. */
  isDirty: (path: string) => boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function button(label: string, run: () => void, cls = "") {
  const b = el("button", "pbtn " + cls, label);
  b.onclick = run;
  return b;
}
function section(host: HTMLElement, title: string) {
  const s = el("section", "psec");
  s.appendChild(el("h3", "", title));
  host.appendChild(s);
  return s;
}

export function createPanels(d: Deps) {
  const { tabs } = d;

  // ------------------------------------------------------------------ overview

  function overview(ws: Workspace = tabs.activeWs) {
    d.showCustom(`overview:${ws.root}`, ws.name, pretty(ws.root), async (host, alive) => {
      host.classList.add("overview");
      const [git, sessions, note] = await Promise.all([
        invoke<any>("git_summary", { path: ws.root }).catch(() => null),
        invoke<{ agent: "claude" | "codex"; id: string; title: string; updated: number }[]>("agent_sessions", { root: ws.root }).catch(() => []),
        invoke<[string, string]>("read_note", { root: ws.root }).catch(() => ["", ""] as [string, string]),
      ]);
      if (!alive()) return;

      const conv = section(host, "Where you left off");
      if (sessions.length) {
        for (const s of sessions.slice(0, 4)) {
          const row = el("div", "orow");
          row.append(el("span", "otag " + s.agent, s.agent === "claude" ? "Claude" : "Codex"), el("span", "otext", s.title), el("span", "odim", d.ago(s.updated)));
          row.appendChild(button("Resume", () => tabs.goAI(s.agent, true, ws, { session: s.id })));
          conv.appendChild(row);
        }
      } else conv.appendChild(el("p", "odim", "No Claude or Codex conversations in this folder yet."));

      if (git) {
        const g = section(host, "Code");
        const parts = [git.branch ? `On ${git.branch}` : "Detached", git.changed ? `${git.changed} changed file${git.changed === 1 ? "" : "s"}` : "no uncommitted changes"];
        if (git.ahead) parts.push(`${git.ahead} to push`);
        if (git.behind) parts.push(`${git.behind} to pull`);
        g.appendChild(el("p", "", parts.join(", ") + "."));
        if (git.last_subject) g.appendChild(el("p", "odim", `Last commit: ${git.last_subject}${git.last_time ? `, ${d.ago(git.last_time * 1000)}` : ""}`));
        if (git.changed && settings.gitPanel) g.appendChild(button("Review changes", () => review(ws)));
      }

      const runs = tabs.wsTabs(ws).filter((t) => t.lastRun && t.lastRun.files.length);
      if (runs.length) {
        const r = section(host, "What the last runs changed");
        for (const t of runs) {
          const run = t.lastRun!;
          r.appendChild(el("p", "odim", `${tabs.title(t)}, ${d.ago(run.at)}: ${run.files.length} file${run.files.length === 1 ? "" : "s"}`));
          for (const f of run.files.slice(0, 8)) {
            const row = el("div", "orow");
            const name = button(f.startsWith(ws.root + "/") ? f.slice(ws.root.length + 1) : pretty(f), () => d.open(f), "link");
            row.appendChild(name);
            r.appendChild(row);
          }
          if (run.files.length > 8) r.appendChild(el("p", "odim", `and ${run.files.length - 8} more`));
        }
        if (settings.gitPanel) r.appendChild(button("Review changes", () => review(ws)));
      }

      const tasks = openTasks(note[1]);
      const n = section(host, "Open tasks");
      if (tasks.length) {
        const ul = el("ul", "otasks");
        tasks.slice(0, 8).forEach((t) => ul.appendChild(el("li", "", t)));
        n.appendChild(ul);
        if (tasks.length > 8) n.appendChild(el("p", "odim", `and ${tasks.length - 8} more`));
      } else n.appendChild(el("p", "odim", "No open tasks in this project's notes. Add lines like “- [ ] check the ETL”."));
      n.appendChild(button("Open notes", () => d.open("notes:" + ws.root)));

      const servers = d.servers();
      if (servers.length) {
        const s = section(host, "Running");
        for (const sv of servers) {
          const row = el("div", "orow");
          row.append(el("span", "otext mono", `:${sv.port}`), el("span", "odim", sv.command));
          row.appendChild(button("Preview", () => d.open(`http://localhost:${sv.port}`)));
          s.appendChild(row);
        }
      }

      if (ws.commands.length) {
        const c = section(host, "Quick commands");
        const wrap = el("div", "ochips");
        ws.commands.forEach((cmd) => wrap.appendChild(button(cmd, () => tabs.send(cmd), "chip")));
        c.appendChild(wrap);
      }
    });
  }

  // ------------------------------------------------------------------ git review

  interface Change { path: string; rel: string; status: string; staged: boolean }

  function review(ws: Workspace = tabs.activeWs) {
    d.showCustom(`git:${ws.root}`, `Changes in ${ws.name}`, "Review, stage, commit and push", async (host, alive) => {
      host.classList.add("review");
      let list: Change[] = [];
      try { list = await invoke<Change[]>("git_changes", { path: ws.root }); }
      catch (e) { host.appendChild(el("p", "odim", String(e))); return; }
      if (!alive()) return;
      const reload = () => review(ws);
      if (!list.length) {
        host.appendChild(el("p", "odim", "Nothing to commit. Everything is up to date with the last commit."));
        host.appendChild(button("Push", () => push(ws, reload)));
        return;
      }
      const files = el("div", "rfiles");
      const diff = el("pre", "rdiff");
      const showDiff = async (c: Change) => {
        files.querySelectorAll(".rrow").forEach((r) => r.classList.toggle("on", (r as HTMLElement).dataset.path === c.path));
        diff.textContent = "Loading…";
        const text = await invoke<string>("git_diff", { path: c.path }).catch((e) => String(e));
        diff.replaceChildren(...(text || "No textual changes (binary file or only a mode change).").split("\n").slice(0, 4000).map((l) => {
          const cls = l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : l.startsWith("@@") ? "hunk" : "";
          const line = el("div", cls, l || " ");
          return line;
        }));
      };
      for (const c of list) {
        const row = el("div", "rrow");
        row.dataset.path = c.path;
        const box = el("input");
        box.type = "checkbox";
        box.checked = c.staged;
        box.title = c.staged ? "Staged for commit. Untick to unstage." : "Tick to stage for commit.";
        box.onchange = async () => {
          try { await invoke("git_stage", { root: ws.root, paths: [c.path], stage: box.checked }); c.staged = box.checked; }
          catch (e) { box.checked = !box.checked; message(String(e), { title: "Git", kind: "error" }); }
        };
        const name = el("button", "rname", c.rel);
        name.onclick = () => showDiff(c);
        const discard = button("Discard", async () => {
          const ok = await ask(c.status === "untracked"
            ? `Move the new file ${c.rel} to the Trash?`
            : `Throw away all changes to ${c.rel} since the last commit? This cannot be undone.`,
            { title: "Discard changes?", kind: "warning", okLabel: "Discard", cancelLabel: "Cancel" });
          if (!ok) return;
          try { await invoke("git_discard", { root: ws.root, path: c.path, untracked: c.status === "untracked" }); reload(); }
          catch (e) { message(String(e), { title: "Git", kind: "error" }); }
        }, "quiet");
        row.append(box, el("span", "rstat " + c.status, c.status[0].toUpperCase()), name, discard);
        files.appendChild(row);
      }
      const msg = el("textarea", "rmsg");
      msg.placeholder = "Commit message";
      msg.rows = 2;
      const commit = async (andPush: boolean) => {
        if (!list.some((c) => c.staged)) {
          const all = await ask("Nothing is staged. Stage every changed file and commit?", { title: "Commit", okLabel: "Stage All and Commit", cancelLabel: "Cancel" });
          if (!all) return;
          await invoke("git_stage", { root: ws.root, paths: list.map((c) => c.path), stage: true }).catch((e) => message(String(e), { title: "Git", kind: "error" }));
        }
        try {
          await invoke("git_commit", { root: ws.root, message: msg.value });
          if (andPush) await push(ws, reload); else reload();
        } catch (e) { message(String(e), { title: "Commit failed", kind: "error" }); }
      };
      const actions = el("div", "ractions");
      actions.append(button("Commit", () => commit(false), "primary"), button("Commit and Push", () => commit(true)), button("Push", () => push(ws, reload), "quiet"));
      host.append(files, msg, actions, diff);
      void showDiff(list[0]);
    });
  }

  async function push(ws: Workspace, done: () => void) {
    try { await invoke("git_push", { root: ws.root }); done(); }
    catch (e) { message(String(e), { title: "Push failed", kind: "error" }); }
  }

  // ------------------------------------------------------------------ prompt library (⌘;)

  const SEED = `# Prompts

Each heading is a prompt. Write {{name}} where Fawn should ask you for a value.

## Review the changes
Review the uncommitted changes in this project. Point out bugs, risky edits and anything that does not match the existing style. Do not change files yet.

## Explain this file
Explain what {{file}} does, how it fits into the project and what I should be careful about when changing it.

## Write tests
Write tests for {{what}}. Use the test setup the project already has and run them.
`;

  async function loadPrompts() {
    const text = await invoke<string>("read_state", { name: "prompts" }).catch(() => "");
    return text.trim() ? text : SEED;
  }

  async function prompts() {
    if (!settings.promptLibrary) return;
    const text = await loadPrompts();
    const list = parsePrompts(text);
    palette.openList({
      placeholder: "Send a saved prompt to the current terminal",
      empty: "No prompt matches. Choose Edit Prompts to add one.",
      onClose: () => tabs.active?.term.focus(),
      items: (q) => [
        ...list.filter((p) => palette.fuzzy(q, p.name + " " + p.body, 0) > 0).map((p) => ({ label: p.name, detail: p.body.replace(/\s+/g, " ").slice(0, 70), run: () => usePrompt(p.body) })),
        { label: "Edit Prompts…", detail: "Headings are names, text below is the prompt", run: () => editPrompts() },
      ],
    });
  }

  async function usePrompt(body: string, values: Record<string, string> = {}) {
    const vars = promptVars(body).filter((v) => !(v in values));
    if (vars.length) {
      const v = vars[0];
      palette.openPrompt({
        placeholder: v, hint: `Value for {{${v}}}`, multiline: false,
        onSubmit: (val) => usePrompt(body, { ...values, [v]: val }),
        onClose: () => {},
      });
      return;
    }
    const t = tabs.active;
    if (t) tabs.sendPrompt(t, fillPrompt(body, values));
  }

  async function editPrompts() {
    d.showTextEditor("prompts:", "Prompt library", "Saved automatically. ## Name starts a prompt; {{name}} asks for a value.", await loadPrompts(),
      (t) => void invoke("write_state", { name: "prompts", text: t }));
  }

  // ------------------------------------------------------------------ search everywhere (⌘⇧F)

  interface Hit { label: string; detail: string; run: () => void; rank: number }
  const noteCache = new Map<string, { at: number; text: string }>();

  async function notes(ws: Workspace) {
    const c = noteCache.get(ws.root);
    if (c && Date.now() - c.at < 20000) return c.text;
    const [, text] = await invoke<[string, string]>("read_note", { root: ws.root }).catch(() => ["", ""] as [string, string]);
    noteCache.set(ws.root, { at: Date.now(), text });
    return text;
  }

  function terminalHits(q: string): Hit[] {
    const needle = q.toLowerCase();
    const hits: Hit[] = [];
    for (const t of tabs.tabs) {
      const buf = t.term.buffer.active;
      const from = Math.max(0, buf.length - 3000);
      let n = 0;
      for (let y = buf.length - 1; y >= from && n < 3; y--) {
        const line = buf.getLine(y)?.translateToString(true) ?? "";
        if (line.toLowerCase().includes(needle)) {
          n++;
          hits.push({ label: line.trim().slice(0, 90), detail: `Terminal: ${tabs.title(t)} in ${t.ws.name}`, rank: 3, run: () => revealInTerminal(t, q) });
        }
      }
    }
    return hits;
  }

  function revealInTerminal(t: Tab, q: string) {
    tabs.activate(t);
    t.search.findPrevious(q, { caseSensitive: false, decorations: { matchBackground: "#4a4430", activeMatchBackground: "#8a6d2b", matchOverviewRuler: "#e3c27f", activeMatchColorOverviewRuler: "#f5b94a" } });
  }

  function projectFor(cwd: string | null): Workspace {
    if (!cwd) return tabs.activeWs;
    return [...tabs.workspaces].sort((a, b) => b.root.length - a.root.length).find((w) => cwd === w.root || cwd.startsWith(w.root + "/")) ?? tabs.activeWs;
  }

  function searchEverywhere() {
    let timer = 0;
    palette.openList({
      placeholder: "Search terminals, notes, files and past conversations",
      empty: "Nothing found. Type at least two letters.",
      onClose: () => tabs.active?.term.focus(),
      items: (q) => new Promise<palette.PItem[]>((resolve) => {
        clearTimeout(timer);
        if (q.length < 2) return resolve([]);
        timer = window.setTimeout(async () => {
          const needle = q.toLowerCase();
          const out: Hit[] = terminalHits(q);
          for (const ws of tabs.workspaces) {
            const text = await notes(ws);
            text.split("\n").forEach((line, i) => {
              if (line.toLowerCase().includes(needle)) out.push({ label: line.trim().slice(0, 90), detail: `Notes: ${ws.name}, line ${i + 1}`, rank: 2, run: () => { tabs.switchWs(ws); d.open("notes:" + ws.root); } });
            });
          }
          const [files, chats] = await Promise.all([
            invoke<{ path: string; line: number; text: string }[]>("search_files", { root: tabs.activeWs.root, query: q }).catch(() => []),
            invoke<{ agent: "claude" | "codex"; id: string; cwd: string | null; title: string; snippet: string; updated: number }[]>("search_chats", { query: q }).catch(() => []),
          ]);
          for (const f of files.slice(0, 60)) out.push({ label: f.text, detail: `${tilde(f.path).replace(tilde(tabs.activeWs.root) + "/", "")}:${f.line}`, rank: 1, run: () => d.open(f.path, f.line) });
          for (const c of chats) {
            const ws = projectFor(c.cwd);
            out.push({ label: c.snippet, detail: `${c.agent === "claude" ? "Claude" : "Codex"}: “${c.title}” in ${c.cwd ? pretty(c.cwd) : ws.name}, ${d.ago(c.updated)}`, rank: 0, run: () => { tabs.switchWs(ws); tabs.goAI(c.agent, true, ws, { session: c.id }); } });
          }
          resolve(out.sort((a, b) => b.rank - a.rank).slice(0, 150));
        }, 220);
      }),
    });
  }

  // ------------------------------------------------------------------ find and replace in files (⌘⇧H)

  interface FileHits { path: string; count: number; lines: { line: number; before: string; after: string }[] }
  function replaceInFiles(ws: Workspace = tabs.activeWs) {
    d.showCustom(`replace:${ws.root}`, "Replace in files", `Find and replace in every text file of ${ws.name}`, (host, alive) => {
      host.classList.add("replace");
      const form = el("div", "rform");
      const find = el("input");
      find.placeholder = "Find";
      find.setAttribute("aria-label", "Find");
      const repl = el("input");
      repl.placeholder = "Replace with";
      repl.setAttribute("aria-label", "Replace with");
      const opt = (label: string, title: string) => {
        const b = el("button", "ropt", label);
        b.title = title;
        b.setAttribute("aria-pressed", "false");
        b.onclick = () => { b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true")); schedule(); };
        return b;
      };
      const caseBtn = opt("Aa", "Match case");
      const wordBtn = opt("ab", "Whole words only");
      const reBtn = opt(".*", "Regular expression; $1 in the replacement inserts a group");
      const go = button("Replace", () => void replaceAll(), "primary");
      go.disabled = true;
      form.append(find, el("span", "ropts"), repl, go);
      form.children[1].append(caseBtn, wordBtn, reBtn);
      const status = el("p", "rstatus", `Searches the text files of ${ws.name}, skipping what git ignores.`);
      const body = el("div", "rbody");
      host.append(form, status, body);
      requestAnimationFrame(() => find.focus());

      const on = (b: HTMLElement) => b.getAttribute("aria-pressed") === "true";
      const query = () => ({ query: find.value, regex: on(reBtn), case: on(caseBtn), word: on(wordBtn) });
      let hits: FileHits[] = [];
      const skip = new Set<string>();
      let seq = 0;
      let timer = 0;
      const schedule = () => { clearTimeout(timer); timer = window.setTimeout(() => void search(), 250); };
      find.oninput = schedule;
      repl.oninput = schedule;
      find.onkeydown = repl.onkeydown = (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void replaceAll(); };

      const picked = () => hits.filter((h) => !skip.has(h.path) && !d.isDirty(h.path));
      const updateGo = () => {
        const p = picked();
        const n = p.reduce((a, h) => a + h.count, 0);
        go.disabled = !p.length;
        go.textContent = p.length ? `Replace ${n} in ${p.length} file${p.length === 1 ? "" : "s"}` : "Replace";
      };

      const search = async () => {
        const my = ++seq;
        if (!find.value) { hits = []; body.replaceChildren(); status.textContent = `Searches the text files of ${ws.name}, skipping what git ignores.`; updateGo(); return; }
        try { hits = await invoke<FileHits[]>("find_in_files", { root: ws.root, find: query(), with: repl.value }); }
        catch (e) { if (my === seq) { hits = []; body.replaceChildren(); status.textContent = String(e); updateGo(); } return; }
        if (my !== seq || !alive()) return;
        const total = hits.reduce((a, h) => a + h.count, 0);
        status.textContent = !hits.length ? "No matches." : `${total} match${total === 1 ? "" : "es"} in ${hits.length} file${hits.length === 1 ? "" : "s"}${hits.length >= 500 ? " (the first 500 files)" : ""}. Untick a file to leave it as it is.`;
        draw();
      };

      const draw = () => {
        body.replaceChildren();
        for (const h of hits) {
          const sec = el("section", "rfile");
          const head = el("label", "rhead");
          const box = el("input");
          box.type = "checkbox";
          const dirty = d.isDirty(h.path);
          box.checked = !skip.has(h.path) && !dirty;
          box.disabled = dirty;
          box.onchange = () => { if (box.checked) skip.delete(h.path); else skip.add(h.path); sec.classList.toggle("off", !box.checked); updateGo(); };
          const rel = h.path.startsWith(ws.root + "/") ? h.path.slice(ws.root.length + 1) : tilde(h.path);
          head.append(box, el("span", "rpath", rel), el("span", "rcount", dirty ? "unsaved in Fawn: save it first" : String(h.count)));
          sec.classList.toggle("off", !box.checked);
          sec.appendChild(head);
          for (const l of h.lines) {
            const row = el("button", "rline");
            row.title = `Open line ${l.line}`;
            row.onclick = () => d.open(h.path, l.line);
            // Before and after once there is a replacement; just the line while only finding.
            row.append(el("span", "rnum", String(l.line)), el("span", repl.value ? "rbefore" : "rplain", l.before));
            if (repl.value) row.append(el("span", "rafter", l.after));
            sec.appendChild(row);
          }
          if (h.count > h.lines.length) sec.appendChild(el("p", "odim", `${h.count - h.lines.length} more in this file`));
          body.appendChild(sec);
        }
        updateGo();
      };

      const replaceAll = async () => {
        const files = picked();
        if (!files.length) return;
        const n = files.reduce((a, h) => a + h.count, 0);
        if (!(await ask(`Replace ${n} match${n === 1 ? "" : "es"} of “${find.value}” with “${repl.value}” in ${files.length} file${files.length === 1 ? "" : "s"}? There is no undo, but git shows every change in Review Changes.`,
          { title: "Replace in files", kind: "warning", okLabel: "Replace", cancelLabel: "Cancel" }))) return;
        try {
          const [changed, count] = await invoke<[number, number]>("replace_in_files", { root: ws.root, find: query(), with: repl.value, files: files.map((h) => h.path) });
          status.textContent = `Replaced ${count} in ${changed} file${changed === 1 ? "" : "s"}.`;
          hits = []; skip.clear(); body.replaceChildren(); updateGo();
        } catch (e) { status.textContent = String(e); }
      };
    });
  }

  // ------------------------------------------------------------------ task queue (⌘⇧L)

  /** "Added 14:05", "Added 2 Dec 14:05, finished 16:40 after 2 h 35 min". */
  function when(ms: number): string {
    const dt = new Date(ms), now = new Date();
    const time = dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    if (dt.toDateString() === now.toDateString()) return time;
    const day = dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(dt.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
    return `${day} ${time}`;
  }
  function span(ms: number): string {
    const m = Math.max(1, Math.round(ms / 60000));
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
  }
  /** The agent's final message under a finished task: three lines, click for all of it. */
  function addResult(main: HTMLElement, x: Task) {
    if (x.asked) main.appendChild(el("span", "qasked", `Asked: ${x.asked}`));
    if (!x.result) return;
    const r = el("span", "qresult", x.result);
    r.title = "Click to show all of it";
    r.onclick = (e) => { e.stopPropagation(); r.classList.toggle("open"); r.title = r.classList.contains("open") ? "" : "Click to show all of it"; };
    r.addEventListener("pointerdown", (e) => e.stopPropagation()); // not a drag
    main.appendChild(r);
  }
  function taskTimes(x: Task): string {
    const parts = [x.scheduled ? `Scheduled for ${when(x.scheduled)}` : x.added ? `Added ${when(x.added)}` : "Added before dates were kept"];
    if (x.finished) parts.push(`finished ${when(x.finished)}${x.sent ? ` after ${span(x.finished - x.sent)}` : ""}`);
    else if (x.sent) parts.push(`sent ${when(x.sent)}`);
    return parts.join(", ");
  }

  function queue(t: Tab | null = tabs.active, schedule = false) {
    if (!t) return;
    d.showCustom(`queue:${t.key}`, `Task queue`, "Each task is sent when the agent finishes the previous one", (host) => {
      host.classList.add("queue");
      // The composer survives redraws so typing is never interrupted by progress updates.
      const composer = el("div", "qcompose");
      const input = el("textarea");
      input.rows = 2;
      input.placeholder = "Describe the next task. Paste or drop images and files to include them.";
      input.setAttribute("aria-label", "New task");
      const addBtn = button("Add", () => addTask(), "primary");
      // A time for the task: it then goes out by itself at that time.
      const clock = el("button", "qclock");
      clock.innerHTML = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.6"/></svg>`;
      clock.title = "Send at a time";
      clock.setAttribute("aria-label", "Send at a time");
      composer.append(input, clock, addBtn);
      const whenRow = el("div", "qwhen hidden");
      const date = el("input") as HTMLInputElement; date.type = "date";
      const time = el("input") as HTMLInputElement; time.type = "time";
      const repeat = el("select") as HTMLSelectElement;
      for (const [v, l] of [["once", "Once"], ["daily", "Every day"], ["weekdays", "Every weekday"], ["weekly", "Every week"]]) repeat.appendChild(Object.assign(el("option", "", l), { value: v }));
      const whenNote = el("span", "qwhennote");
      whenRow.append(el("span", "qwhenlabel", "Send at"), date, time, repeat, whenNote);
      const pad = (n: number) => String(n).padStart(2, "0");
      const picked = () => { const [y, m, dd] = date.value.split("-").map(Number); const [h, mi] = time.value.split(":").map(Number); return new Date(y, m - 1, dd, h, mi).getTime(); };
      const syncWhen = () => {
        const at = picked();
        whenNote.textContent = Number.isFinite(at) ? describeWhen({ at: firstAt(at, repeat.value as Repeat), repeat: repeat.value as Repeat }) : "";
      };
      [date, time, repeat].forEach((x) => x.addEventListener("input", syncWhen));
      const scheduling = () => !whenRow.classList.contains("hidden");
      clock.onclick = () => {
        const on = !scheduling();
        whenRow.classList.toggle("hidden", !on);
        clock.classList.toggle("on", on);
        addBtn.textContent = on ? "Schedule" : "Add";
        if (on && !date.value) {
          // Next 09:00: today if it is still ahead, otherwise tomorrow.
          const d = new Date();
          if (d.getHours() >= 9) d.setDate(d.getDate() + 1);
          date.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
          time.value = "09:00";
        }
        syncWhen();
        input.focus();
      };
      const keys = el("p", "qkeys", "Enter adds the task. ⇧Enter starts a new line. The clock sends it at a time you choose.");
      const addTask = async () => {
        const text = input.value.trim();
        if (!text) return;
        if (scheduling()) {
          const rep = repeat.value as Repeat;
          let at = picked();
          if (!Number.isFinite(at)) { void message("Choose a date and a time.", { title: "Schedule task", kind: "warning" }); return; }
          at = firstAt(at, rep);
          if (at <= Date.now()) {
            if (rep === "once") { void message("That time has already passed. Choose a later one.", { title: "Schedule task", kind: "warning" }); return; }
            at = nextAt(at, rep, Date.now())!;
          }
          // Never typed into anything but the agent it was meant for.
          const now = tabs.effectiveKind(t);
          const kind = now !== "shell" ? now : t.launched ?? "shell";
          t.schedule.push({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text, at, repeat: rep, kind, added: Date.now() });
          t.schedule.sort((a, b) => a.at - b.at);
        } else if (t.queue && t.queue.done < t.queue.items.length) t.queue.items.push(...newTasks([text]));
        else t.queue = { items: newTasks([text]), done: 0, running: false };
        input.value = "";
        tabs.save(); draw(); input.focus();
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); addTask(); }
      });
      input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 200) + "px"; });
      acceptFiles(input);

      const body = el("div", "qbody");
      host.append(body, whenRow, composer, keys);

      /** Tasks waiting for their time, soonest first. */
      const scheduleBox = () => {
        const box = el("div", "qsched");
        if (!t.schedule.length) return box;
        box.appendChild(el("h4", "", "Scheduled"));
        const list = el("ol", "qlist");
        for (const s of t.schedule) {
          const li = el("li", "next");
          const num = el("span", "qnum");
          num.innerHTML = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.6"/></svg>`;
          const main = el("div", "qmain");
          const agent = s.kind === "claude" ? "Claude" : s.kind === "codex" ? "Codex" : "the terminal";
          main.append(el("span", "qtext", s.text), el("span", "qtime", `${describeWhen(s)}. Goes to ${agent}; Fawn must be open and the Mac awake.`));
          const now = button("Send Now", () => {
            if (s.repeat === "once") t.schedule = t.schedule.filter((x) => x !== s);
            tabs.enqueueScheduled(t, s, true);
            draw();
          }, "quiet small");
          now.title = "Put it in the queue and send it now; a repeating task keeps its next time";
          const rm = el("button", "qrm");
          rm.title = s.repeat === "once" ? "Remove this scheduled task" : "Stop repeating and remove";
          rm.innerHTML = icon("close", 12);
          rm.onclick = () => { t.schedule = t.schedule.filter((x) => x !== s); tabs.save(); draw(); };
          li.append(num, main, now, rm);
          list.appendChild(li);
        }
        box.appendChild(list);
        return box;
      };

      const draw = () => {
        const q = t.queue;
        const total = q?.items.length ?? 0;
        const done = Math.min(q?.done ?? 0, total);
        body.replaceChildren();

        // Status line and the one action that matters now.
        const head = el("div", "qhead");
        const state = !total ? "empty" : done >= total ? "done" : q!.running ? "running" : done ? "paused" : "ready";
        const label = { empty: "No tasks yet", ready: `${total} task${total === 1 ? "" : "s"} ready`, running: q?.sentAt ? `Working on ${done + 1} of ${total}` : `Sending ${done + 1} of ${total} when the agent is free`, paused: q?.sentAt ? `Paused; task ${done + 1} of ${total} is still with the agent` : `Paused before ${done + 1} of ${total}`, done: `All ${total} done` }[state];
        const pill = el("span", `qpill ${state}`);
        pill.append(el("span", "qdot"), el("span", "", label));
        head.appendChild(pill);
        head.appendChild(el("span", "qagent", `${tabs.title(t)} in ${t.ws.name}`));
        const act = el("div", "qact");
        if (state === "running") act.appendChild(button("Pause", () => { q!.running = false; tabs.save(); draw(); }));
        if (state === "ready" || state === "paused") act.appendChild(button(state === "ready" ? "Start" : "Resume", () => { tabs.startQueue(t); draw(); }, "primary"));
        if (total) act.appendChild(button(state === "done" ? "Clear" : "Clear All", async () => {
          if (state !== "done" && !(await ask("Remove every task from this queue?", { title: "Clear queue?", okLabel: "Clear", cancelLabel: "Cancel" }))) return;
          t.queue = null; tabs.save(); draw();
        }, "quiet"));
        head.appendChild(act);
        body.appendChild(head);

        if (!total) {
          const empty = el("div", "qempty");
          empty.append(
            el("p", "qlead", "Line up work for this agent."),
            el("p", "odim", "Add tasks below and press Start. Fawn types the first into this terminal, waits until Claude or Codex records that it has finished (a question for you, or a long command, is not finished), then types the next. Drag tasks that are still waiting to change their order."),
          );
          body.append(scheduleBox(), empty, historyBox);
          return;
        }
        if (total) {
          const bar = el("div", "qbar");
          const fill = el("span");
          fill.style.width = `${(done / total) * 100}%`;
          bar.appendChild(fill);
          body.appendChild(bar);
        }
        const list = el("ol", "qlist");
        // Tasks not yet typed into the terminal can be dragged into a new order.
        const firstMovable = done + (q!.sentAt !== undefined ? 1 : 0);
        q!.items.forEach((item, i) => {
          const st = i < done ? "done" : i === done && (q!.running || q!.sentAt) ? "now" : "next";
          const li = el("li", st);
          li.dataset.i = String(i);
          const num = el("span", "qnum", st === "done" ? "✓" : String(i + 1));
          const main = el("div", "qmain");
          main.append(el("span", "qtext", item.text), el("span", "qtime", taskTimes(item)));
          addResult(main, item);
          li.append(num, main);
          if (st === "now") li.appendChild(el("span", "qtag", q!.sentAt ? "Working" : "Waiting"));
          if (st === "next") {
            const rm = el("button", "qrm");
            rm.title = "Remove this task";
            rm.innerHTML = icon("close", 12);
            rm.onclick = () => { q!.items.splice(i, 1); if (!q!.items.length) t.queue = null; tabs.save(); draw(); };
            li.appendChild(rm);
          }
          if (i >= firstMovable) {
            li.classList.add("movable");
            li.title = "Drag to change the order";
            li.addEventListener("pointerdown", (e) => dragTask(e, li, list, firstMovable));
          }
          list.appendChild(li);
        });
        body.appendChild(list);
        body.appendChild(scheduleBox());
        body.appendChild(historyBox);
      };

      // Drag with pointer events (the webview's own drag and drop is reserved for files).
      let dragging = false;
      const dragTask = (e: PointerEvent, li: HTMLElement, list: HTMLElement, firstMovable: number) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
        const startY = e.clientY;
        let moved = false;
        const movable = () => [...list.children].filter((c) => Number((c as HTMLElement).dataset.i) >= firstMovable || c === li) as HTMLElement[];
        const move = (ev: PointerEvent) => {
          if (!moved && Math.abs(ev.clientY - startY) < 5) return;
          if (!moved) { moved = dragging = true; li.classList.add("dragging"); list.classList.add("sorting"); window.getSelection()?.removeAllRanges(); }
          ev.preventDefault();
          const others = movable().filter((c) => c !== li);
          const after = others.find((c) => { const r = c.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
          if (after) { if (li.nextElementSibling !== after) list.insertBefore(li, after); }
          else if (others.length && list.lastElementChild !== li) list.appendChild(li);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          if (!moved) return;
          dragging = false;
          const q = t.queue;
          if (q) {
            const order = movable().map((c) => Number(c.dataset.i));
            const start = done0(q);
            if (order.every((n) => n >= start && n < q.items.length)) {
              const moved = order.map((n) => q.items[n]);
              q.items.splice(start, moved.length, ...moved);
              tabs.save();
            }
          }
          draw();
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      };
      // The queue may have moved on during a drag; only tasks still waiting are reordered.
      const done0 = (q: { done: number; sentAt?: number }) => q.done + (q.sentAt !== undefined ? 1 : 0);

      // Finished tasks are kept for good (Fawn's data folder, tasks.jsonl), even after Clear.
      const historyBox = el("details", "qhistory");
      const summary = el("summary", "", "Finished earlier in this project");
      const past = el("ol", "qlist qpast");
      const tableBtn = button("Open as table", async () => {
        try { d.open(await invoke<string>("task_log_table")); }
        catch (e) { void message(`Could not write the table: ${e}`, { title: "Task history", kind: "error" }); }
      }, "quiet");
      tableBtn.title = "Every finished task from all projects, as tasks.csv: sort, filter, or query it in the data panel";
      const pastBar = el("div", "qpastbar");
      pastBar.append(el("span", "odim", "Kept in Fawn's data folder, also after Clear."), tableBtn);
      historyBox.append(summary, pastBar, past);
      historyBox.addEventListener("toggle", async () => {
        if (!historyBox.open) return;
        const rows = await invoke<(Task & { agent: string })[]>("task_log_list", { root: t.ws.root, limit: 200 }).catch(() => []);
        past.replaceChildren(...(rows.length ? rows.map((r) => {
          const li = el("li", "done");
          const main = el("div", "qmain");
          main.append(el("span", "qtext", r.text), el("span", "qtime", `${r.agent === "codex" ? "Codex" : r.agent === "claude" ? "Claude" : "Terminal"}, ${taskTimes(r)}`));
          addResult(main, r);
          li.append(el("span", "qnum", "✓"), main);
          return li;
        }) : [el("p", "odim", "Tasks this project's queues finish are listed here.")]));
      });
      draw();
      input.focus();
      if (schedule) clock.click();
      redrawQueue = () => { if (!host.isConnected) redrawQueue = null; else if (!dragging) draw(); };
    });
  }
  let redrawQueue: (() => void) | null = null;

  // ------------------------------------------------------------------ new project

  function newProject() {
    d.showCustom("new-project:", "New project", "A folder laid out like your other projects", (host) => {
      host.classList.add("wizard");
      const form = el("form", "wform");
      const field = (label: string, input: HTMLElement, help = "") => {
        const l = el("label", "wfield");
        l.append(el("span", "", label), input);
        if (help) l.appendChild(el("small", "odim", help));
        form.appendChild(l);
      };
      const name = el("input"); name.placeholder = "acme-holding"; name.required = true; name.spellcheck = false;
      const desc = el("input"); desc.placeholder = "Acme HR analytics: SAP → ClickHouse → Tableau";
      const parentBtn = button("", () => {}, "quiet wpath");
      const current = tabs.activeWs.root;
      let parent = current.slice(0, current.lastIndexOf("/")) || current;
      const showParent = () => { parentBtn.textContent = pretty(parent); };
      showParent();
      parentBtn.type = "button";
      parentBtn.onclick = async () => {
        const f = await pickFile({ directory: true, defaultPath: parent, title: "Where to create the project" });
        if (typeof f === "string") { parent = f; showParent(); }
      };
      const tpl = el("select");
      tpl.appendChild(Object.assign(el("option", "", "Nothing, start plain"), { value: "" }));
      for (const w of tabs.workspaces) tpl.appendChild(Object.assign(el("option", "", `Like ${w.name}`), { value: w.root }));
      tpl.value = tabs.activeWs.root;
      const areas = el("input"); areas.placeholder = "etl, dashboards, data-permissions"; areas.spellcheck = false;
      const check = (label: string, on: boolean) => { const l = el("label", "wcheck"); const c = el("input"); c.type = "checkbox"; c.checked = on; l.append(c, el("span", "", label)); form.appendChild(l); return c; };
      field("Name", name, "The folder name.");
      field("What it is", desc, "One line. Goes into CLAUDE.md and AGENTS.md.");
      field("Location", parentBtn);
      field("Agent setup", tpl, "Copies .claude commands and hooks, skills, .codex and .gitignore. Never copies notes, data, archives or credentials.");
      field("Modules", areas, "Comma separated. Each gets for-claude/CLAUDE.md, history.md and archive/.");
      const git = check("Start a git repository", true);
      const venv = check("Create a Python environment (.venv)", false);
      const claude = check("Open Claude in the new project", true);
      const go = el("button", "pbtn primary", "Create Project"); go.type = "submit";
      const out = el("p", "odim");
      form.append(go, out);
      form.onsubmit = async (e) => {
        e.preventDefault();
        go.disabled = true; out.textContent = "Creating…";
        try {
          const root = await invoke<string>("project_create", { spec: {
            parent, name: name.value.trim(), description: desc.value, template: tpl.value || null,
            areas: areas.value.split(",").map((a) => a.trim()).filter(Boolean), git: git.checked, venv: venv.checked,
          } });
          d.addProject(root);
          const ws = tabs.activeWs;
          if (claude.checked) await tabs.goAI("claude", true, ws, "new");
        } catch (err) {
          out.textContent = String(err);
          const made = String(err).match(/Created: (.+)$/);
          if (made) d.addProject(made[1]);
        } finally { go.disabled = false; }
      };
      host.appendChild(form);
      name.focus();
    });
  }

  /** Called on every model change; keeps an open queue panel up to date. */
  const refresh = () => { redrawQueue?.(); redrawTodos?.(); };

  // ------------------------------------------------------------------ to-dos (Reminders)

  let redrawTodos: (() => void) | null = null;
  function procs() {
    d.showCustom("procs:", "Running processes", "What runs in Fawn's terminals, and the memory it takes", async (host) => {
      const { buildProcs } = await import("./procs");
      buildProcs(host, tabs);
    });
  }
  function todos() {
    d.showCustom("todos:", "To-dos", "Synced with the Fawn list in Reminders", async (host) => {
      const { buildTodos } = await import("./todos");
      redrawTodos = buildTodos(host, tabs);
    });
  }

  // ------------------------------------------------------------------ data (optional)

  function data(ws: Workspace = tabs.activeWs, start?: string) {
    if (!settings.dataPanel) return;
    d.showCustom(`data:${ws.root}`, `Data in ${ws.name}`, "SQL on files and databases. Read only unless you untick it.", async (host) => {
      const { buildDataPanel } = await import("./datapanel");
      buildDataPanel(host, ws, tabs, (p) => d.open(p), start);
    });
  }

  return { overview, review, prompts, editPrompts, searchEverywhere, replaceInFiles, queue, newProject, refresh, data, todos, procs };
}
