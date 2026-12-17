/**
 * Is an agent waiting for you? Read from its final message (did it end on a question?) and from
 * its screen (is a permission or choice menu open?). Turkish and English. Unit tested.
 */

const plain = (s: string) => s.replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim();
const LIST = /^\s*([-*+•]|\d+[.)]|[a-zA-Z][.)])\s+/;

/** Polite endings that do not wait for anything: "Anything else?", "Başka bir şey var mı?" */
const CLOSER = /^(anything else|is there anything else|need anything else|başka (bir )?(şey|isteğin|sorun)|let me know if you (need|have|want) (anything|any|more|further)|başka bir şey (olursa|gerekirse|istersen))/i;
/** Turkish question particle as the last word: "yapayım mı", "ister misin", "uygun mu", "doğru muyuz". */
const TR_PARTICLE = /(^|\s)m[ıiuü](y[ıiuü]m|y[ıiuü]z|s[ıiuü]n|s[ıiuü]n[ıiuü]z|d[ıiuü]r|yd[ıiuü])?[.!…]*$/i;
/** Asking without a question mark. */
const ASK_EN = /\b(let me know (which|what|whether|how|when|where|if (i should|you'?d (prefer|like)|you want))|please (confirm|choose|pick|decide|tell me|let me know|approve)|(tell|show) me (which|what|whether|how)|i('| a)m waiting for your|waiting for your (answer|choice|approval|go-ahead|confirmation))\b/i;
const ASK_TR = /(söyle(r misin|yin|rsen|rseniz)?|haber ver(ir misin|in|irsen)?|onayla(r mısın|yın|rsan)?|seç(er misin|in|ebilirsin)|belirt(ir misin|in)?|karar ver(ir misin|in)?|(onayını|cevabını|yanıtını|kararını) bekliyorum)[.!…]*$/i;
/** A short last line after the question that does not end the asking: "Önerim A." */
const ASIDE = /^(\(|önerim|benim önerim|tavsiyem|i('d)? recommend|my (recommendation|suggestion)|recommendation|suggestion)/i;

export function isQuestion(line: string): boolean {
  const l = plain(line);
  if (!l || CLOSER.test(l)) return false;
  return /[?？]["'”)\]]*$/.test(l) || TR_PARTICLE.test(l) || ASK_EN.test(l) || ASK_TR.test(l);
}

/** The asking sentence of a line: its last sentence that is a question, or the line. */
function sentenceOf(line: string): string {
  const l = plain(line.replace(LIST, ""));
  const parts = l.split(/(?<=[.!?…])\s+(?=\S)/);
  const q = [...parts].reverse().find(isQuestion) ?? l;
  return q.length > 200 ? q.slice(0, 199) + "…" : q;
}

const linesOf = (p: string) => p.split("\n").filter((l) => plain(l));

/**
 * The question an agent's reply ends on, or "" when it ends on anything else. Only the end
 * counts: a question in the middle of a report is not one for you. These all end on a question:
 *   "…\n\nShould I also update the docs?"
 *   "…\n\nHangisini yapayım?\n\n1. A\n2. B"          (options after the question)
 *   "…\n\nDevam etmemi ister misin\n\nÖnerim A."      (no question mark, a short aside after)
 */
export function questionOf(reply: string): string {
  const paras = reply.trim().split(/\n\s*\n/).map((p) => p.replace(/\s+$/, "")).filter((p) => p.trim());
  let i = paras.length - 1;
  if (i < 0 || /^\s*```/.test(paras[i])) return "";
  // A short recommendation after the question.
  if (i > 0 && linesOf(paras[i]).length === 1 && plain(paras[i]).length < 140 && ASIDE.test(plain(paras[i])) && !isQuestion(paras[i])) i--;
  // A list at the end: a list of questions, or the options of the question above it.
  let lines = linesOf(paras[i]);
  let k = lines.length;
  while (k > 0 && (LIST.test(lines[k - 1]) || /^\s{2,}\S/.test(lines[k - 1]))) k--;
  const options = lines.slice(k);
  if (options.length) {
    const q = options.find(isQuestion);
    if (q) return sentenceOf(q);
    if (k === 0) {
      if (i === 0) return "";
      lines = linesOf(paras[--i]);
      k = lines.length;
    }
    const last = lines[k - 1] ?? "";
    // "Which one?" or "Pick one:" / "Hangisini istersin:" right above the options.
    const lead = plain(last);
    if (isQuestion(last) || (/:$/.test(lead) && /\b(which|hangi\S*|choose|pick|seç\S*|prefer|tercih|istersin|ister misin)\b/i.test(lead))) return sentenceOf(last);
    return "";
  }
  const last = lines[lines.length - 1] ?? "";
  if (isQuestion(last)) return sentenceOf(last);
  // The question, then one short aside on the same paragraph.
  const before = lines[lines.length - 2];
  if (before && isQuestion(before) && plain(last).length < 100 && ASIDE.test(plain(last))) return sentenceOf(before);
  return "";
}

/** The first sentence of a reply, short enough for a notification. */
export function gist(reply: string): string {
  const first = plain(reply.trim().split(/\n/).find((l) => plain(l)) ?? "");
  const s = first.split(/(?<=[.!?])\s/)[0];
  return s.length > 140 ? s.slice(0, 139) + "…" : s;
}

/**
 * A choice menu at the bottom of an agent's screen: Claude's and Codex's permission prompts
 * ("Do you want to make this edit?  ❯ 1. Yes  2. No") and their multiple-choice questions.
 * Returns the question shown above the options, "Waiting for your choice" when there is none,
 * or "" when no menu is open. `lines` are the screen's rows, top to bottom.
 */
export function screenAsk(lines: string[]): string {
  const rows = lines.map((l) => l.replace(/^[\s│┃|╭╰╮╯]+|[\s│┃|╭╰╮╯]+$/g, "")).filter((l) => l && !/^[─━-]+$/.test(l)).slice(-30);
  const picked = rows.findIndex((l) => /^[❯›>▶→]\s*\d+[.)]\s+\S/.test(l));
  if (picked < 0) return "";
  const options = rows.filter((l) => /^([❯›>▶→]\s*)?\d+[.)]\s+\S/.test(l)).length;
  if (options < 2) return "";
  const hint = rows.some((l) => /esc to cancel|enter to (select|confirm|submit)|to navigate|do you want|would you like|allow .*\?|proceed\?|approve/i.test(l));
  if (!hint) return "";
  const first = rows.findIndex((l) => /^([❯›>▶→]\s*)?\d+[.)]\s+\S/.test(l));
  for (let k = first - 1; k >= Math.max(0, first - 8); k--) {
    const l = plain(rows[k]);
    if (/[?？]$/.test(l)) return l.length > 160 ? l.slice(0, 159) + "…" : l;
  }
  return "Waiting for your choice";
}

export interface ScreenMenu {
  /** The question above the options, or "" when there is none. */
  question: string;
  /** What the agent wants to do: the lines between the menu's title and its question. */
  detail: string[];
  /** Numbered options as shown; `n` is the key that picks one. */
  options: { n: string; label: string; picked: boolean }[];
}

/**
 * The open menu on an agent's screen, for the chat view to show as buttons. Same rules as
 * `screenAsk`: numbered options, one marked, and a hint that it is a menu.
 */
export function screenMenu(lines: string[]): ScreenMenu | null {
  if (!screenAsk(lines)) return null;
  const rows = lines.map((l) => l.replace(/^[\s│┃|╭╰╮╯]+|[\s│┃|╭╰╮╯]+$/g, "")).slice(-40);
  const OPT = /^([❯›>▶→]\s*)?(\d+)[.)]\s+(.+)$/;
  const last = rows.reduce((a, l, i) => (OPT.test(l) ? i : a), -1);
  // The options block: numbered rows going up from the last one, blank rows and wrapped text allowed.
  let first = last;
  for (let i = last - 1; i >= 0 && last - i < 16; i--) { if (OPT.test(rows[i])) first = i; else if (rows[i] && !/^\s/.test(lines[lines.length - rows.length + i] ?? "")) break; }
  const options: ScreenMenu["options"] = [];
  for (let i = first; i <= last; i++) {
    const m = rows[i].match(OPT);
    if (m) options.push({ n: m[2], label: plain(m[3]), picked: !!m[1] });
    else if (rows[i].trim() && options.length) options[options.length - 1].label += " " + plain(rows[i]);
  }
  // The question: nearest line above ending in "?"; the detail: what sits above it, up to a rule.
  let q = -1;
  for (let k = first - 1; k >= Math.max(0, first - 8); k--) if (/[?？]$/.test(plain(rows[k]))) { q = k; break; }
  const detail: string[] = [];
  for (let k = (q >= 0 ? q : first) - 1; k >= 0 && detail.length < 12; k--) {
    if (/^[─━-]{3,}$/.test(rows[k].trim())) break;
    detail.unshift(rows[k]);
  }
  while (detail.length && !detail[0].trim()) detail.shift();
  while (detail.length && !detail[detail.length - 1].trim()) detail.pop();
  return { question: q >= 0 ? plain(rows[q]) : "", detail, options };
}
