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
  const numbered = numberedAsk(lines);
  if (numbered) return numbered;
  const m = screenMenu(lines);
  return m ? (m.question || "Waiting for your choice") : "";
}

function numberedAsk(lines: string[]): string {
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
  /** The options top to bottom; `picked` is the one the cursor is on. */
  options: { label: string; picked: boolean }[];
  /** Options carry numbers ("1. Yes"). Either way they are chosen with the arrow keys and Enter. */
  numbered: boolean;
}

/** Words that only a menu's footer or prompt uses, never Claude's message box. */
const MENU_HINT = /enter to (select|confirm|submit|continue)|esc to (cancel|go back|exit)|to navigate|↑\s*\/?\s*↓|tab to amend|do you want|would you like|proceed\?|allow .*\?/i;
const MARK = /^(\s*)([❯›▶→>])\s+(\S.*)$/;
const RULE = (s: string | undefined) => !!s && /[─━▔▁═]{6,}/.test(s) && /^[\s─━▔▁═-]+$/.test(s);

/**
 * The open menu on an agent's screen, numbered ("❯ 1. Yes  2. No") or not ("❯ No, exit
 * / Yes, I trust this folder"), for the chat view to show as buttons and for the status dot.
 * `lines` are the screen's rows, top to bottom, with their leading spaces.
 */
export function screenMenu(lines: string[]): ScreenMenu | null {
  const raw = lines.slice(-40).map((l) => l.replace(/^[│┃|]/, " ").replace(/\s*[│┃|]\s*$/, "").replace(/\s+$/, ""));
  // Without key help, only a numbered list (1, 2, 3…) with the cursor on one, at the bottom.
  const hinted = raw.some((l) => MENU_HINT.test(l));
  // The cursor row: the last marked row that is not Claude's message box (that one sits between two rules).
  let at = -1;
  for (let i = raw.length - 1; i >= 0; i--) {
    if (!MARK.test(raw[i]) || MENU_HINT.test(raw[i])) continue;
    if (RULE(raw[i - 1]) || RULE(raw[i + 1])) continue;
    at = i; break;
  }
  if (at < 0) return null;
  const m = raw[at].match(MARK)!;
  const col = raw[at].indexOf(m[3]);
  const indent = (l: string) => l.length - l.trimStart().length;
  const inBlock = (l: string | undefined) => !!l && !!l.trim() && indent(l) >= col && !MENU_HINT.test(l) && !RULE(l);
  let top = at, bottom = at;
  while (inBlock(raw[top - 1])) top--;
  while (inBlock(raw[bottom + 1])) bottom++;
  // Numbered options may go on below a rule ("3. Type something." ──── "4. Chat about this").
  for (;;) {
    let k = bottom + 1;
    while (k < raw.length && (RULE(raw[k]) || !raw[k].trim()) && k - bottom < 3) k++;
    const last = raw[bottom].trim().match(/^(?:[❯›▶→>]\s*)?(\d+)[.)]\s/) ?? raw.slice(top, bottom + 1).reverse().map((l) => l.trim().match(/^(?:[❯›▶→>]\s*)?(\d+)[.)]\s/)).find(Boolean);
    const next = raw[k]?.trim().match(/^(?:[❯›▶→>]\s*)?(\d+)[.)]\s/);
    if (k === bottom + 1 || !last || !next || Number(next[1]) !== Number(last[1]) + 1 || indent(raw[k]) !== col) break;
    bottom = k;
    while (inBlock(raw[bottom + 1])) bottom++;
  }
  const options: ScreenMenu["options"] = [];
  for (let i = top; i <= bottom; i++) {
    if (RULE(raw[i]) || !raw[i].trim()) continue;
    const text = i === at ? m[3] : raw[i].trim();
    // A row at the options' column is an option; a deeper one belongs to the option above it.
    if (i === at || indent(raw[i]) === col || !options.length) options.push({ label: plain(text), picked: i === at });
  }
  if (options.length < 2) return null;
  const numbered = options.every((o) => /^\d+[.)]\s/.test(o.label));
  if (!hinted) {
    const inOrder = numbered && options.every((o, i) => o.label.startsWith(`${i + 1}.`) || o.label.startsWith(`${i + 1})`));
    if (!inOrder || raw.slice(bottom + 1).some((l) => l.trim())) return null;
  }
  if (numbered) for (const o of options) o.label = o.label.replace(/^\d+[.)]\s+/, "");
  // The question: nearest line above ending in "?"; the detail: what sits above it, up to a rule.
  let q = -1;
  for (let k = top - 1; k >= Math.max(0, top - 8); k--) if (/[?？]$/.test(plain(raw[k]))) { q = k; break; }
  const detail: string[] = [];
  for (let k = (q >= 0 ? q : top) - 1; k >= 0 && detail.length < 12; k--) {
    if (RULE(raw[k])) break;
    detail.unshift(raw[k]);
  }
  while (detail.length && !detail[0].trim()) detail.shift();
  while (detail.length && !detail[detail.length - 1].trim()) detail.pop();
  return { question: q >= 0 ? plain(raw[q]) : "", detail, options, numbered };
}

/** Keys that move a menu's cursor from the picked option to `index` and choose it. */
export function menuKeys(m: ScreenMenu, index: number): string[] {
  const from = Math.max(0, m.options.findIndex((o) => o.picked));
  const d = index - from;
  return [...Array(Math.abs(d)).fill(d > 0 ? "\x1b[B" : "\x1b[A"), "\r"];
}

export interface ScreenPanel {
  /** The panel's rows as drawn, without the footer. */
  lines: string[];
  /** Its key help ("←/→ to switch · Esc to close"). */
  footer: string;
}

const PANEL_FOOTER = /esc to (close|go back|exit|dismiss)/i;

/**
 * A panel Claude draws over its message box for a command (/usage, /model, /config, /status…):
 * it ends with a key help line that closes it with Esc. Not a menu (that is `screenMenu`).
 */
export function screenPanel(lines: string[]): ScreenPanel | null {
  if (screenMenu(lines)) return null;
  const raw = lines.slice(-45).map((l) => l.replace(/\s+$/, ""));
  let f = -1;
  for (let i = raw.length - 1; i >= Math.max(0, raw.length - 6); i--) if (PANEL_FOOTER.test(raw[i])) { f = i; break; }
  if (f < 0) return null;
  const out: string[] = [];
  for (let k = f - 1; k >= 0 && out.length < 34; k--) {
    if (RULE(raw[k])) break;
    out.unshift(raw[k]);
  }
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  if (!out.length) return null;
  // Common indentation off, so the panel's own columns stay aligned.
  const pad = Math.min(...out.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return { lines: out.map((l) => l.slice(pad)), footer: raw[f].trim() };
}

/** The option that lets you answer in your own words ("Type something.", "Other"), or -1. */
export function freeTextOption(m: ScreenMenu): number {
  return m.options.findIndex((o) => /^(type something|type your own|type an answer|other)\b/i.test(o.label));
}

/** What is typed in Claude's message box (the "❯" row between two rules), or null if none is on screen. */
export function inputBoxText(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*❯\s?(.*)$/);
    if (!m) continue;
    const ruleAbove = [1, 2, 3].some((d) => RULE(lines[i - d]));
    if (!ruleAbove) continue;
    // The box may hold several lines: gather until the rule below.
    const out = [m[1]];
    for (let k = i + 1; k < lines.length && !RULE(lines[k]); k++) out.push(lines[k].trim());
    return out.join(" ").replace(/\s+/g, " ").trim();
  }
  return null;
}
