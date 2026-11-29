import { invoke } from "@tauri-apps/api/core";
import { humanSize } from "./preview";
import { icon } from "./icons";

interface Entry { name: string; path: string; dir: boolean; size: number }
interface Row { e: Entry; depth: number }

/**
 * The project's file tree. Folders expand in place; the expanded set belongs to
 * the project, so switching projects brings back exactly what was open.
 */
export class FileTree {
  root = "";
  hidden = false;
  selected: string | null = null;
  expanded: Set<string> = new Set();
  private kids = new Map<string, Entry[]>();
  private rows: Row[] = [];
  private lastSig = "";

  onFile: (path: string) => void = () => {};
  onInsert: (path: string) => void = () => {};
  onContext: (e: MouseEvent, path: string, dir: boolean) => void = () => {};
  onExpandChange: () => void = () => {};

  constructor(private list: HTMLElement) {
    list.addEventListener("click", (e) => this.click(e as MouseEvent));
    list.addEventListener("dblclick", (e) => {
      const r = this.rowAt(e);
      if (r && !r.e.dir) invoke("open_external", { path: r.e.path });
    });
    list.addEventListener("contextmenu", (e) => {
      const r = this.rowAt(e);
      if (!r) return;
      e.preventDefault();
      this.onContext(e as MouseEvent, r.e.path, r.e.dir);
    });
    // Cheap poll so files an agent creates show up without a manual refresh.
    setInterval(() => { if (!document.hidden && this.root) this.reload(); }, 2500);
  }

  private rowAt(e: Event): Row | undefined {
    const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-i]");
    return li ? this.rows[Number(li.dataset.i)] : undefined;
  }

  private click(e: MouseEvent) {
    const r = this.rowAt(e);
    if (!r) return;
    if (e.altKey) return this.onInsert(r.e.path);
    if (r.e.dir) return void this.toggle(r.e.path);
    this.select(r.e.path);
    this.onFile(r.e.path);
  }

  select(path: string | null) { this.selected = path; this.render(true); }

  async setRoot(root: string, expanded: Set<string>, selected: string | null) {
    const changed = root !== this.root;
    this.root = root;
    this.expanded = expanded;
    this.selected = selected;
    if (changed) this.kids.clear();
    await this.reload(true);
    if (changed) this.list.scrollTop = 0;
  }

  async toggle(dir: string) {
    if (this.expanded.has(dir)) this.expanded.delete(dir);
    else {
      this.expanded.add(dir);
      if (!this.kids.has(dir)) await this.load(dir);
    }
    this.onExpandChange();
    this.render(true);
  }

  collapseAll() { this.expanded.clear(); this.onExpandChange(); this.render(true); }

  async setHidden(on: boolean) { this.hidden = on; this.kids.clear(); await this.reload(true); }

  private async load(dir: string) {
    try { this.kids.set(dir, await invoke<Entry[]>("list_dir", { path: dir, hidden: this.hidden })); }
    catch { this.kids.set(dir, []); }
  }

  /** Re-read the root and every open folder, then redraw only if something changed. */
  async reload(force = false) {
    const root = this.root;
    const dirs = [root, ...[...this.expanded].filter((d) => d.startsWith(root + "/"))];
    await Promise.all(dirs.map((d) => this.load(d)));
    if (root === this.root) this.render(force);
  }

  private flatten(dir: string, depth: number, out: Row[]) {
    for (const e of this.kids.get(dir) ?? []) {
      out.push({ e, depth });
      if (e.dir && this.expanded.has(e.path)) this.flatten(e.path, depth + 1, out);
    }
  }

  private render(force = false) {
    const rows: Row[] = [];
    this.flatten(this.root, 0, rows);
    const sig = this.selected + "|" + rows.map((r) => r.e.path + (r.e.dir && this.expanded.has(r.e.path) ? "/" : "") + r.e.size).join("\n");
    if (!force && sig === this.lastSig) return;
    this.lastSig = sig;
    this.rows = rows;

    if (!rows.length) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = this.hidden ? "This folder is empty." : "No visible files. Hidden files are off.";
      return this.list.replaceChildren(li);
    }
    this.list.replaceChildren(...rows.map((r, i) => {
      const { e, depth } = r;
      const li = document.createElement("li");
      li.dataset.i = String(i);
      const open = e.dir && this.expanded.has(e.path);
      li.className = (e.dir ? "dir" : "file") + (open ? " open" : "") + (e.path === this.selected ? " sel" : "");
      li.style.setProperty("--depth", String(depth));
      li.title = e.dir ? e.name : `${e.name}, ${humanSize(e.size)}\nDouble-click to open, ⌥-click to type the path`;
      li.innerHTML = `<span class="chev">${e.dir ? icon("chevron", 10) : ""}</span>${icon(e.dir ? "folder" : "file", 14)}<span class="fname"></span>`;
      li.querySelector(".fname")!.textContent = e.name;
      return li;
    }));
  }
}
