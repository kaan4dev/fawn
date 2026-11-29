/**
 * One floating box for every quick action: jump to a terminal (⌘P), find a file (⌘O),
 * write a prompt for both agents (⌘⇧Enter), save a command.
 */
export interface PItem { label: string; detail?: string; run: () => void }

const box = document.getElementById("palette")!;
const input = document.getElementById("palette-input") as HTMLInputElement;
const area = document.getElementById("palette-text") as HTMLTextAreaElement;
const list = document.getElementById("palette-list")!;
const hint = document.getElementById("palette-hint")!;

let items: PItem[] = [];
let sel = 0;
let source: ((q: string) => PItem[] | Promise<PItem[]>) | null = null;
let submit: ((text: string) => void) | null = null;
let onClose: () => void = () => {};
let seq = 0;

export function isOpen() { return !box.classList.contains("hidden"); }

export function close() {
  if (!isOpen()) return;
  box.classList.add("hidden");
  source = null;
  submit = null;
  onClose();
}

export function openList(opts: { placeholder: string; empty: string; items: (q: string) => PItem[] | Promise<PItem[]>; onClose: () => void }) {
  source = opts.items;
  submit = null;
  onClose = opts.onClose;
  box.dataset.mode = "list";
  box.dataset.empty = opts.empty;
  input.placeholder = opts.placeholder;
  input.value = "";
  sel = 0;
  box.classList.remove("hidden");
  input.focus();
  refresh();
}

export function openPrompt(opts: { placeholder: string; hint: string; multiline: boolean; value?: string; onSubmit: (text: string) => void; onClose: () => void }) {
  source = null;
  submit = opts.onSubmit;
  onClose = opts.onClose;
  box.dataset.mode = opts.multiline ? "text" : "line";
  hint.textContent = opts.hint;
  list.replaceChildren();
  const field = opts.multiline ? area : input;
  field.placeholder = opts.placeholder;
  field.value = opts.value ?? "";
  box.classList.remove("hidden");
  field.focus();
  if (opts.multiline) autosize();
}

async function refresh() {
  if (!source) return;
  const my = ++seq;
  const result = await source(input.value.trim());
  if (my !== seq || !source) return;
  items = result.slice(0, 200);
  sel = Math.min(sel, Math.max(0, items.length - 1));
  draw();
}

function draw() {
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "none";
    li.textContent = box.dataset.empty ?? "";
    return list.replaceChildren(li);
  }
  list.replaceChildren(...items.map((it, i) => {
    const li = document.createElement("li");
    if (i === sel) li.className = "sel";
    li.innerHTML = `<span class="what"></span><span class="where"></span>`;
    li.children[0].textContent = it.label;
    li.children[1].textContent = it.detail ?? "";
    li.onmousedown = (e) => { e.preventDefault(); choose(i); };
    return li;
  }));
  list.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function choose(i: number) {
  const it = items[i];
  close();
  it?.run();
}

function autosize() {
  area.style.height = "auto";
  area.style.height = Math.min(area.scrollHeight, 260) + "px";
}

input.addEventListener("input", () => { sel = 0; if (source) refresh(); });
input.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") return close();
  if (box.dataset.mode === "line") {
    if (e.key === "Enter") { const v = input.value; const s = submit; close(); s?.(v); }
    return;
  }
  if (e.key === "ArrowDown") { sel = Math.min(sel + 1, items.length - 1); draw(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); }
  else if (e.key === "Enter") { e.preventDefault(); choose(sel); }
});
area.addEventListener("input", autosize);
area.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") return close();
  // Enter sends; ⇧Enter adds a line.
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    const v = area.value.trim();
    const s = submit;
    close();
    if (v) s?.(v);
  }
});
input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== area) close(); }, 0));
area.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) close(); }, 0));

/** Subsequence match with a bonus for hits in the file name and at word starts. */
export function fuzzy(q: string, text: string, nameStart: number): number {
  if (!q) return 1;
  const t = text.toLowerCase();
  const s = q.toLowerCase();
  let score = 0, ti = 0, last = -2;
  for (const ch of s) {
    if (ch === " ") continue;
    const i = t.indexOf(ch, ti);
    if (i < 0) return 0;
    score += 1;
    if (i === last + 1) score += 3;
    if (i >= nameStart) score += 2;
    if (i === 0 || "/._- ".includes(t[i - 1])) score += 2;
    last = i;
    ti = i + 1;
  }
  return score - t.length * 0.01;
}
