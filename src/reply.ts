/** Reading an agent's final message: did it end on a question for you? Unit tested. */

const plain = (s: string) => s.replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim();

/**
 * The question an agent's reply ends on, or "" when it ends on anything else. Only the last
 * paragraph counts: "Should I also update the docs?" after a report is a question for you;
 * a question in the middle of a report is not.
 */
export function questionOf(reply: string): string {
  const paras = reply.trim().split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paras[paras.length - 1];
  if (!last || /^```/.test(last)) return "";
  const lines = last.split("\n").map(plain).filter(Boolean);
  const tail = lines[lines.length - 1] ?? "";
  if (!/[?？]\)?$/.test(tail)) return "";
  // The last sentence (or the whole line when it is a single sentence).
  const sentences = tail.split(/(?<=[.!?…])\s+(?=\S)/);
  const q = sentences[sentences.length - 1];
  return q.length > 200 ? q.slice(0, 199) + "…" : q;
}

/** The first sentence of a reply, short enough for a notification. */
export function gist(reply: string): string {
  const first = plain(reply.trim().split(/\n/).find((l) => plain(l)) ?? "");
  const s = first.split(/(?<=[.!?])\s/)[0];
  return s.length > 140 ? s.slice(0, 139) + "…" : s;
}
