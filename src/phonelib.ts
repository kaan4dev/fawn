/** Pure helpers for phone control. Unit tested. */

export interface Choice { label: string; send: string }
export interface Prompt { question: string; choices: Choice[] }

/**
 * Find a question an agent is waiting on at the bottom of the screen:
 * numbered options ("❯ 1. Yes", "2. No, and tell Claude…") or a "(y/n)" question.
 */
export function detectChoices(lines: string[]): Prompt | null {
  const tail = lines.map((l) => l.replace(/[│┃|]\s*$/, "").replace(/^\s*[│┃|]/, "")).slice(-24);
  // Numbered options, the last block on screen.
  let end = -1;
  for (let i = tail.length - 1; i >= 0; i--) if (/^\s*(?:[❯›>▶]\s*)?\d\.\s+\S/.test(tail[i])) { end = i; break; }
  if (end >= 0 && tail.length - end <= 8) {
    const opts: { n: number; label: string }[] = [];
    let i = end;
    while (i >= 0) {
      const m = tail[i].match(/^\s*(?:[❯›>▶]\s*)?(\d)\.\s+(.+?)\s*$/);
      if (m) opts.unshift({ n: Number(m[1]), label: m[2] });
      else if (tail[i].trim() && !/^\s{4,}\S/.test(tail[i])) break; // stop at the question, allow wrapped option text
      i--;
    }
    const ordered = opts.length >= 2 && opts.every((o, k) => o.n === k + 1);
    if (ordered) {
      const question = tail.slice(Math.max(0, i - 2), i + 1).map((l) => l.trim()).filter(Boolean).pop() ?? "";
      if (question.includes("?")) return { question, choices: opts.map((o) => ({ label: o.label.replace(/\s*\((esc|\w)\)\s*$/i, ""), send: String(o.n) })) };
    }
  }
  // "Continue? (y/n)" style.
  const last = tail.map((l) => l.trim()).filter(Boolean).pop() ?? "";
  if (/\?\s*[([]\s*y\s*\/\s*n\s*[)\]]\s*:?$/i.test(last)) return { question: last, choices: [{ label: "Yes", send: "y" }, { label: "No", send: "n" }] };
  return null;
}

/** Only single option keys may be sent as an answer. */
export function validChoice(send: unknown): send is string {
  return typeof send === "string" && /^[0-9yn]$/.test(send);
}

/** `abs` relative to the project folder `root`, or null when it is outside. */
export function relTo(root: string, abs: string): string | null {
  const r = root.replace(/\/+$/, "");
  if (abs === r) return "";
  return abs.startsWith(r + "/") ? abs.slice(r.length + 1) : null;
}

/**
 * Files matching what was typed on the phone, best first: the name before the folder, the start
 * of the name before the middle. Turkish and English letters match either case.
 */
export function rankFiles(rels: string[], query: string, limit = 60): string[] {
  const low = (s: string) => s.toLocaleLowerCase("tr").replace(/i̇/g, "i");
  const words = low(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored: { rel: string; score: number }[] = [];
  for (const rel of rels) {
    const path = low(rel);
    const name = path.slice(path.lastIndexOf("/") + 1);
    let score = 0;
    for (const w of words) {
      if (name.startsWith(w)) score += 4;
      else if (name.includes(w)) score += 3;
      else if (path.includes(w)) score += 1;
      else { score = -1; break; }
    }
    if (score > 0) scored.push({ rel, score: score * 1000 - rel.length });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.rel);
}
