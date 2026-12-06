/** Tasks with a time: when they go out next. Pure, unit tested. */

export type Repeat = "once" | "daily" | "weekdays" | "weekly";

export interface Scheduled {
  id: string;
  text: string;
  /** When it goes out next, ms since the epoch (local time as picked). */
  at: number;
  repeat: Repeat;
  /** The agent it was meant for ("claude", "codex" or "shell"): never typed into anything else. */
  kind: string;
  added: number;
}

/** Sent late (Mac asleep, Fawn closed) by at most this much: still sent. Later: missed. */
export const GRACE = 60 * 60 * 1000;

const addDays = (ms: number, n: number) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
const weekend = (ms: number) => [0, 6].includes(new Date(ms).getDay());

/** The first time after `now` a repeating task goes out again, or null for a one-off. Keeps the clock time across DST. */
export function nextAt(at: number, repeat: Repeat, now: number): number | null {
  if (repeat === "once") return null;
  let t = at;
  for (let i = 0; i < 4000 && t <= now; i++) t = addDays(t, repeat === "weekly" ? 7 : 1);
  if (repeat === "weekdays") while (weekend(t)) t = addDays(t, 1);
  return t;
}

/** A first time that falls on a weekend for a weekdays task moves to Monday. */
export function firstAt(at: number, repeat: Repeat): number {
  let t = at;
  if (repeat === "weekdays") while (weekend(t)) t = addDays(t, 1);
  return t;
}

/** What to do with a task at `now`: wait, send it, or note that it was missed. */
export function due(s: Scheduled, now: number): "wait" | "send" | "missed" {
  if (s.at > now) return "wait";
  return now - s.at <= GRACE ? "send" : "missed";
}

/** "Today 09:00", "Mon 8 Dec 09:00", with ", every weekday" and the like. */
export function describe(s: Pick<Scheduled, "at" | "repeat">, now = Date.now()): string {
  const d = new Date(s.at), n = new Date(now);
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const tomorrow = new Date(addDays(now, 1));
  const day = d.toDateString() === n.toDateString() ? "Today"
    : d.toDateString() === tomorrow.toDateString() ? "Tomorrow"
    : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const every = { once: "", daily: ", every day", weekdays: ", every weekday", weekly: `, every ${d.toLocaleDateString("en-GB", { weekday: "long" })}` }[s.repeat];
  return `${day} ${time}${every}`;
}
