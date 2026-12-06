/** User preferences, kept in localStorage. Every read goes through `settings`. */
export interface Settings {
  fontSize: number;
  previewFontSize: number;
  cursorStyle: "bar" | "block" | "underline";
  cursorBlink: boolean;
  /** Rejoin lines that Claude/Codex hard-wrapped and drop their margin when copying. */
  smartCopy: boolean;
  copyOnSelect: boolean;
  notifications: boolean;
  confirmQuit: boolean;
  scrollback: number;
  /** Login shell to start; empty means the user's default shell. */
  shell: string;
  /** Mirror project notes into Apple Notes (folder "Fawn"). */
  appleNotes: boolean;
  /** On launch: ask whether to bring back the last session, always do, or start fresh. */
  restoreSession: "ask" | "always" | "never";
  /** Show a "N changes" row that opens the git review panel. */
  gitPanel: boolean;
  /** ⌘; opens saved prompts. */
  promptLibrary: boolean;
  /** Your own phone number or Apple ID email; Fawn iMessages you when an agent finishes. */
  phone: string;
  phoneNotify: boolean;
  /** Phone control server; started again on launch when on. */
  remote: boolean;
  /** Keep the Mac awake while phone control is on. */
  keepAwake: boolean;
  /** Allow phone control over plain Wi-Fi when Tailscale is not running (not recommended). */
  remoteWifi: boolean;
  /** Wrong phone PINs in the current phone-control window (kept across restarts). */
  remotePinFailures: number;
  /** Phone control turns itself off after this many hours. */
  remoteHours: number;
  /** Seconds since the epoch when the current phone-control window ends. */
  remoteUntil: number;
  /** Activate the project's .venv in new terminals. */
  autoVenv: boolean;
  /** Per .venv path: whether it may be activated in new terminals (asked once per environment). */
  venvTrust: Record<string, boolean>;
  /** Run the project's formatter (ruff, black, Prettier) when you save, if the project configures one. */
  formatOnSave: boolean;
  /** Per formatter program: whether Fawn may run it (asked once; it is the project's own code). */
  formatTrust: Record<string, boolean>;
  /** Seconds since the epoch until which Fawn keeps the Mac awake (0: off); survives a restart. */
  awakeUntil: number;
  /** Files that a terminal program `open`s (an agent showing you its work) appear in the preview. */
  catchOpen: boolean;
  /** File links in terminals open with a plain click, not only ⌘-click. Web links always need ⌘. */
  plainClickFiles: boolean;
  /** SQL data panel (⌘K › Query Data, or right-click a CSV, Excel or SQLite file). */
  dataPanel: boolean;
}

const DEFAULTS: Settings = {
  fontSize: 13,
  previewFontSize: 12,
  cursorStyle: "bar",
  cursorBlink: true,
  smartCopy: true,
  copyOnSelect: false,
  notifications: true,
  confirmQuit: true,
  scrollback: 10000,
  shell: "",
  appleNotes: true,
  restoreSession: "ask",
  gitPanel: true,
  promptLibrary: true,
  phone: "",
  phoneNotify: false,
  remote: false,
  keepAwake: true,
  remoteWifi: false,
  remotePinFailures: 0,
  remoteHours: 12,
  remoteUntil: 0,
  autoVenv: true,
  venvTrust: {},
  formatOnSave: true,
  formatTrust: {},
  catchOpen: true,
  plainClickFiles: false,
  awakeUntil: 0,
  dataPanel: false,
};

const KEY = "fawn.settings.v1";
const listeners: ((s: Settings) => void)[] = [];

function load(): Settings {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") }; }
  catch { return { ...DEFAULTS }; }
}

export const settings: Settings = load();

export function update(patch: Partial<Settings>) {
  Object.assign(settings, patch);
  settings.fontSize = clamp(settings.fontSize, 9, 28);
  settings.previewFontSize = clamp(settings.previewFontSize, 9, 24);
  settings.scrollback = clamp(settings.scrollback, 1000, 100000);
  settings.remoteHours = [1, 4, 12, 24].includes(Number(settings.remoteHours)) ? Number(settings.remoteHours) : 12;
  localStorage.setItem(KEY, JSON.stringify(settings));
  listeners.forEach((l) => l(settings));
}

export function reset() { update({ ...DEFAULTS }); }
export function onSettings(l: (s: Settings) => void) { listeners.push(l); }
export const defaults = DEFAULTS;

function clamp(n: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, Math.round(Number(n) || lo))); }
