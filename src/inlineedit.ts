/**
 * Edit with Claude (⌘K with a selection in the editor): a one-line request under the selection,
 * Claude's answer replaces it, and the change shows inline (old in red, new in green) to keep or
 * undo. Claude gets the file for context but no tools: it can only answer with text.
 */
import type { EditorView } from "@codemirror/view";

/** The request sent to Claude. Pure, unit tested. */
export function editPrompt(o: { rel: string; doc: string; from: number; to: number; instruction: string }): string {
  const sel = o.doc.slice(o.from, o.to);
  // Long files: the part around the selection is enough context.
  const ctx = 60_000;
  let before = o.doc.slice(0, o.from), after = o.doc.slice(o.to);
  if (before.length > ctx) before = "[…]\n" + before.slice(-ctx);
  if (after.length > ctx) after = after.slice(0, ctx) + "\n[…]";
  const where = sel ? "Replace the part marked <<<SELECTION … SELECTION>>>." : "Insert new text where <<<CURSOR>>> is.";
  return [
    `You are editing the file ${o.rel}. ${where}`,
    "",
    `Request: ${o.instruction.trim()}`,
    "",
    "The file:",
    "",
    before + (sel ? `<<<SELECTION\n${sel}\nSELECTION>>>` : "<<<CURSOR>>>") + after,
    "",
    `Answer with ONLY the new text that ${sel ? "replaces the selection" : "goes at the cursor"}: no explanation, no Markdown code fences, no markers. Keep the file's indentation and style.`,
  ].join("\n");
}

/** Claude's answer as the replacement: fences dropped, the selection's trailing newline kept. */
export function cleanAnswer(answer: string, selected: string): string {
  let a = answer.replace(/\r\n?/g, "\n");
  const fence = /^\s*```[\w+-]*\n([\s\S]*?)\n```\s*$/.exec(a);
  if (fence) a = fence[1];
  a = a.replace(/^\n+/, "").replace(/\s+$/, "");
  if (selected.endsWith("\n")) a += "\n";
  return a;
}

export interface EditHost {
  view: EditorView;
  body: HTMLElement;
  rel: string;
  cwd: string;
  agent: string;
  run: (prompt: string) => Promise<string>;
  cancel: () => void;
  /** The change is in the document: show it for review. */
  review: (original: string, from: number, to: number) => void;
}

/** Show the request box under the selection. */
export function openEditBox(h: EditHost) {
  h.body.querySelector(".ai-edit")?.remove();
  const { view } = h;
  const r = view.state.selection.main;
  const from = r.from, to = r.to;
  const box = document.createElement("div");
  box.className = "ai-edit";
  const input = document.createElement("input");
  input.placeholder = r.empty ? `What should ${h.agent} write here?` : `What should ${h.agent} change in the selection?`;
  input.setAttribute("aria-label", "Request for Claude");
  const hint = document.createElement("span");
  hint.className = "hint";
  hint.textContent = "↩ Send · Esc Close";
  box.append(input, hint);
  // Under the selection's last line, inside the editor's scroll area.
  const place = () => {
    const c = view.coordsAtPos(to) ?? view.coordsAtPos(from);
    const host = h.body.getBoundingClientRect();
    const top = c ? c.bottom - host.top + h.body.scrollTop + 6 : 40;
    box.style.top = `${Math.max(8, top)}px`;
  };
  h.body.appendChild(box);
  place();
  input.focus();
  let busy = false;
  const close = () => { if (busy) h.cancel(); box.remove(); view.focus(); };
  input.addEventListener("keydown", async (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); return close(); }
    if (e.key !== "Enter" || busy || !input.value.trim()) return;
    e.preventDefault();
    busy = true;
    const original = view.state.doc.toString();
    const selected = original.slice(from, to);
    input.disabled = true;
    box.classList.add("busy");
    hint.textContent = `${h.agent} is writing… Esc cancels`;
    try {
      const answer = await h.run(editPrompt({ rel: h.rel, doc: original, from, to, instruction: input.value }));
      busy = false;
      if (!box.isConnected) return;
      // The text moved on meanwhile (you kept typing): do not paste into the wrong place.
      if (view.state.doc.toString() !== original) { hint.textContent = "The file changed while Claude was writing. Try again."; input.disabled = false; box.classList.remove("busy"); return; }
      const text = cleanAnswer(answer, selected);
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.ai" });
      box.remove();
      h.review(original, from, from + text.length);
    } catch (err) {
      busy = false;
      if (!box.isConnected) return;
      const msg = String(err);
      hint.textContent = msg === "cancelled" ? "Cancelled." : msg;
      input.disabled = false;
      box.classList.remove("busy");
      input.focus();
    }
  });
  box.addEventListener("focusout", () => setTimeout(() => { if (!busy && box.isConnected && !box.contains(document.activeElement)) box.remove(); }, 0));
}
