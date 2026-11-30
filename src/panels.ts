/**
 * Panels shown in the preview: project overview, git review, secrets, the prompt library,
 * and search everywhere (⌘⇧F). Kept out of main.ts; everything they need comes in `deps`.
 */
import { invoke } from "@tauri-apps/api/core";
import { ask, message, open as pickFile } from "@tauri-apps/plugin-dialog";
import { Tabs, Workspace, Tab, pretty, tilde } from "./tabs";
import * as palette from "./palette";
import { settings } from "./settings";
import { parsePrompts, fillPrompt, promptVars, openTasks } from "./promptlib";

interface Deps {
  tabs: Tabs;
  addProject: (root: string) => void;
  showCustom: (key: string, title: string, tip: string, build: (host: HTMLElement, alive: () => boolean) => void | Promise<void>) => void;
  showTextEditor: (key: string, title: string, tip: string, text: string, onSave: (t: string) => void) => void;
  open: (target: string, line?: number) => void;
  servers: () => { port: number; command: string; pid: number }[];
  ago: (ms: number) => string;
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

  // ------------------------------------------------------------------ secrets

  function secrets(ws: Workspace = tabs.activeWs) {
    d.showCustom(`secrets:${ws.root}`, `Secrets for ${ws.name}`, "Stored in the macOS Keychain", (host) => {
      host.classList.add("secrets");
      host.appendChild(el("p", "odim",
        "Each secret becomes an environment variable in this project's new terminals, so scripts and agents can use $NAME without the value ever being written in a file or shown in chat. Values are kept in the macOS Keychain and masked if they appear on screen."));
      const list = el("div", "slist");
      const draw = () => {
        list.replaceChildren(...ws.secrets.map((name) => {
          const row = el("div", "orow");
          row.append(el("span", "otext mono", name), el("span", "odim", "••••••••"));
          row.append(button("Copy", async () => {
            try { await invoke("secret_copy", { root: ws.root, name }); flash(row, "Copied. The clipboard clears in 45 seconds."); }
            catch (e) { message(String(e), { title: "Secrets", kind: "error" }); }
          }, "quiet"));
          row.append(button("Remove", async () => {
            if (!(await ask(`Remove ${name} from the Keychain?`, { title: "Remove secret?", kind: "warning", okLabel: "Remove", cancelLabel: "Cancel" }))) return;
            await invoke("secret_delete", { root: ws.root, name }).catch(() => {});
            ws.secrets = ws.secrets.filter((n) => n !== name);
            tabs.save(); draw();
          }, "quiet"));
          return row;
        }));
        if (!ws.secrets.length) list.appendChild(el("p", "odim", "No secrets yet."));
      };
      const form = el("form", "sform");
      const name = el("input"); name.placeholder = "NAME, e.g. DB_PASSWORD"; name.spellcheck = false; name.autocomplete = "off";
      const value = el("input"); value.type = "password"; value.placeholder = "Value"; value.autocomplete = "off";
      const add = el("button", "pbtn primary", "Save to Keychain"); add.type = "submit";
      form.append(name, value, add);
      form.onsubmit = async (e) => {
        e.preventDefault();
        const n = name.value.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
        try {
          await invoke("secret_set", { root: ws.root, name: n, value: value.value });
          if (!ws.secrets.includes(n)) ws.secrets.push(n);
          tabs.save(); name.value = ""; value.value = ""; draw(); restartHint();
        } catch (err) { message(String(err), { title: "Secrets", kind: "error" }); }
      };
      const imp = button("Import from a file…", async () => {
        const f = await pickFile({ title: "Import NAME=value lines (.env, credentials.md…)", defaultPath: ws.root });
        if (typeof f !== "string") return;
        try {
          const names = await invoke<string[]>("secret_import", { root: ws.root, path: f });
          ws.secrets = [...new Set([...ws.secrets, ...names])];
          tabs.save(); draw(); restartHint();
          const del = await ask(`Imported ${names.length} secret${names.length === 1 ? "" : "s"}: ${names.join(", ")}.\n\nThe values are now in the Keychain. Move ${f.split("/").pop()} to the Trash so they are not also lying in the project?`,
            { title: "Imported", okLabel: "Move to Trash", cancelLabel: "Keep File" });
          if (del) await invoke("git_discard", { root: ws.root, path: f, untracked: true }).catch((e) => message(String(e), { title: "Secrets", kind: "error" }));
        } catch (err) { message(String(err), { title: "Import failed", kind: "error" }); }
      }, "quiet");
      const hint = el("p", "odim shint");
      const restartHint = () => { hint.textContent = "New terminals in this project get the change. Open a new terminal (⌘T) to use it now."; };
      host.append(form, imp, list, hint);
      draw();
    });
  }

  function flash(row: HTMLElement, text: string) {
    const n = el("span", "oflash", text);
    row.appendChild(n);
    setTimeout(() => n.remove(), 3000);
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

  // ------------------------------------------------------------------ task queue (⌘⇧L)

  function queue(t: Tab | null = tabs.active) {
    if (!t) return;
    d.showCustom(`queue:${t.key}`, `Task queue for ${tabs.title(t)}`, "Each task is sent when the agent finishes the previous one", (host) => {
      host.classList.add("queue");
      const draw = () => {
        host.replaceChildren();
        host.appendChild(el("p", "odim", "Write the tasks below, separated by an empty line. Fawn sends the first one, waits until the agent has finished, then sends the next. Leave it running overnight and read the results in the morning."));
        const q = t.queue;
        if (q?.items.length) {
          const ol = el("ol", "qlist");
          q.items.forEach((item, i) => {
            const li = el("li", i < q.done ? "done" : i === q.done && q.running ? "now" : "", item);
            ol.appendChild(li);
          });
          host.appendChild(ol);
          const status = q.done >= q.items.length ? "All tasks are done." : q.running ? `Working on task ${q.done + 1} of ${q.items.length}.` : `Paused before task ${q.done + 1} of ${q.items.length}.`;
          host.appendChild(el("p", "qstatus", status));
          const row = el("div", "ractions");
          if (q.running) row.appendChild(button("Pause", () => { q.running = false; tabs.save(); draw(); }));
          else if (q.done < q.items.length) row.appendChild(button(q.done ? "Resume" : "Start", () => { tabs.startQueue(t); draw(); }, "primary"));
          row.appendChild(button("Clear", () => { t.queue = null; tabs.save(); draw(); }, "quiet"));
          host.appendChild(row);
        }
        const area = el("textarea", "rmsg qinput");
        area.rows = 8;
        area.placeholder = "Add the failing tests for the ETL\n\nRun the dry run and fix what it reports\n\nUpdate history.md with what changed";
        const add = button(q?.items.length ? "Add to Queue" : "Create Queue", () => {
          const items = area.value.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
          if (!items.length) return;
          if (t.queue && t.queue.done < t.queue.items.length) t.queue.items.push(...items);
          else t.queue = { items, done: 0, running: false };
          tabs.save(); draw();
        }, q?.items.length ? "" : "primary");
        host.append(area, add);
      };
      draw();
      redrawQueue = () => { if (host.isConnected) draw(); else redrawQueue = null; };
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
          secrets(ws);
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
  const refresh = () => redrawQueue?.();

  // ------------------------------------------------------------------ data (optional)

  function data(ws: Workspace = tabs.activeWs, start?: string) {
    if (!settings.dataPanel) return;
    d.showCustom(`data:${ws.root}`, `Data in ${ws.name}`, "SQL on files and databases. Read only unless you untick it.", async (host) => {
      const { buildDataPanel } = await import("./datapanel");
      buildDataPanel(host, ws, tabs, (p) => d.open(p), start);
    });
  }

  return { overview, review, secrets, prompts, editPrompts, searchEverywhere, queue, newProject, refresh, data };
}
