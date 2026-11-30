/** Pure helpers for the prompt library and notes tasks. Unit tested. */

export interface Prompt { name: string; body: string }

/** "## Name" starts a prompt; text up to the next "## " is its body. Anything before the first is ignored. */
export function parsePrompts(md: string): Prompt[] {
  const out: Prompt[] = [];
  let cur: Prompt | null = null;
  for (const line of md.split("\n")) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { if (cur) out.push(cur); cur = { name: h[1], body: "" }; continue; }
    if (cur) cur.body += line + "\n";
  }
  if (cur) out.push(cur);
  return out.map((p) => ({ name: p.name, body: p.body.trim() })).filter((p) => p.body);
}

/** Placeholder names in order of first use: "{{file}} and {{ file }}" → ["file"]. */
export function promptVars(body: string): string[] {
  return [...new Set([...body.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map((m) => m[1]))];
}

export function fillPrompt(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (m, k) => (k in values ? values[k] : m));
}

/** Unticked Markdown tasks: "- [ ] do this" → "do this". */
export function openTasks(md: string): string[] {
  return md.split("\n").map((l) => l.match(/^\s*[-*+] \[ \]\s+(.+)$/)?.[1]?.trim()).filter((t): t is string => !!t);
}
