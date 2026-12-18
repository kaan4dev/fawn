/**
 * End-to-end test of the chat view, for developer builds only (main.ts imports it behind
 * import.meta.env.DEV, so release builds do not contain it). Runs only when Fawn was started
 * with FAWN_SELFTEST=/tmp/<folder>: opens a real Claude there, switches it to the chat view and
 * uses the chat like a person would (typing, Enter, menu buttons), timing what shows up.
 * Writes /tmp/fawn-selftest.json and quits.
 */
import { invoke } from "@tauri-apps/api/core";
import type { Tabs, Tab } from "./tabs";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => T, ms: number, step = 50): Promise<T | null> {
  const end = performance.now() + ms;
  while (performance.now() < end) { const v = f(); if (v) return v; await sleep(step); }
  return null;
}

export async function run(tabs: Tabs) {
  const dir = await invoke<string | null>("selftest_dir").catch(() => null);
  if (!dir) return;
  const t0 = performance.now();
  const log: Record<string, unknown>[] = [];
  const note = (what: string, extra: Record<string, unknown> = {}) => log.push({ ms: Math.round(performance.now() - t0), what, ...extra });
  const rows = (t: Tab, n = 18) => {
    const b = t.term.buffer.active, out: string[] = [];
    for (let y = Math.max(0, b.baseY + t.term.rows - n); y < b.baseY + t.term.rows; y++) out.push(b.getLine(y)?.translateToString(true) ?? "");
    return out.filter((l) => l.trim());
  };
  const allText = (t: Tab) => { const b = t.term.buffer.active, out: string[] = []; for (let y = 0; y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? ""); return out.join("\n"); };
  let tab: Tab | null = null;
  if (dir.includes("cmds")) return commands(tabs, dir, note, rows, log);
  if (dir.includes("ask")) return askProbe(tabs, dir, note, rows, log);
  if (dir.includes("rewind")) return rewindProbe(tabs, dir, note, rows, log);
  if (dir.includes("edit")) return editSuite(tabs, dir, note, rows, log);
  if (dir.includes("shot")) return shotScene(tabs, dir, note, log);
  try {
    // Permission prompts on, so the test sees a numbered menu as well.
    localStorage.setItem("fawn.yolo.claude", "off");
    const ws = tabs.addWorkspace("selftest", dir);
    const t = await tabs.open(dir, "claude", true, ws, "new");
    tab = t;
    await tabs.setView(t, "chat");
    const el = (await until(() => t.chat?.el, 5000))!;
    const input = el.querySelector<HTMLTextAreaElement>(".chat-input")!;
    const users = () => [...el.querySelectorAll(".chat-user:not(.pending)")].map((u) => u.textContent ?? "");
    const pendingNotes = () => [...el.querySelectorAll(".chat-pending-note")].map((u) => u.textContent ?? "");
    const replies = () => [...el.querySelectorAll(".chat-md")].map((u) => u.textContent ?? "");
    const menuBtn = (re: RegExp) => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => re.test(b.textContent ?? ""));
    const quiet = () => until(() => t.kind === "claude" && performance.now() - t.lastOutput > 1500 && !el.querySelector(".chat-ask"), 30000);
    const type = (text: string) => {
      input.focus();
      input.value = text;
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    };
    /** Send, then time the early bubble, the transcript's copy and the reply. */
    const roundTrip = async (word: string, label: string) => {
      const s = performance.now();
      type(`Reply with just the word ${word}`);
      const early = await until(() => el.querySelector(".chat-user.pending") || users().some((u) => u.includes(word)), 2000, 10);
      const early_ms = Math.round(performance.now() - s);
      const real = await until(() => users().some((u) => u.includes(word)), 30000);
      const real_ms = Math.round(performance.now() - s);
      const reply = await until(() => replies().some((r) => r.toLowerCase().includes(word.toLowerCase())), 60000);
      note(label, { delivered: !!real, earlyBubble: !!early, early_ms, transcript_ms: real_ms, reply: !!reply, reply_ms: Math.round(performance.now() - s), notes: pendingNotes() });
      return !!real && !!reply;
    };

    if (!(await until(() => t.kind === "claude", 30000))) throw new Error("claude did not start");

    // 1. The folder trust question has no numbers: it must show as buttons, and Yes must keep Claude.
    const trust = await until(() => menuBtn(/trust/i), 20000);
    note("1 trust menu as buttons", { ok: !!trust, options: [...el.querySelectorAll(".chat-ask-opts button")].map((b) => b.textContent), screen: trust ? undefined : rows(t) });
    if (trust) {
      // A message typed while a menu is open must stay in the box (its Enter would answer the menu).
      type("this should wait");
      await sleep(400);
      note("1 typing while menu open", { keptInBox: input.value === "this should wait", claudeStillRunning: t.kind === "claude", state: el.querySelector(".chat-state")?.textContent });
      input.value = "";
      trust.click();
      const gone = await until(() => !el.querySelector(".chat-ask"), 10000);
      await sleep(3000);
      note("1 after Yes", { menuGone: !!gone, claudeStillRunning: t.kind === "claude" });
    }
    await quiet();

    // 2. One message: early bubble, transcript copy, reply.
    await roundTrip("one", "2 single message");

    // 3. A permission prompt (numbered). A message typed meanwhile must wait; Yes lets the command run.
    await quiet();
    type("Use the Bash tool to run exactly: echo fawn-ok-42 — then reply with its output");
    const yes = await until(() => menuBtn(/^yes$/i) ?? menuBtn(/^yes/i), 45000);
    note("3 permission menu", { shown: !!yes, question: el.querySelector(".chat-ask-q")?.textContent, options: [...el.querySelectorAll(".chat-ask-opts button")].map((b) => b.textContent) });
    if (yes) {
      type("this should wait");
      await sleep(400);
      note("3 typing while menu open", { keptInBox: input.value === "this should wait", state: el.querySelector(".chat-state")?.textContent });
      input.value = "";
      yes.click();
      const ran = await until(() => replies().some((r) => r.includes("fawn-ok-42")), 60000);
      note("3 after Yes", { commandRan: !!ran });
    }

    // 4. Three quick messages, as a person sends them.
    await quiet();
    const s4 = performance.now();
    for (const w of ["alpha", "beta", "gamma"]) { type(`Reply with just the word ${w}`); await sleep(600); }
    const all = await until(() => ["alpha", "beta", "gamma"].every((w) => users().some((u) => u.includes(w))), 90000);
    const allReplies = await until(() => ["alpha", "beta", "gamma"].every((w) => replies().some((r) => r.toLowerCase().includes(w))), 120000);
    note("4 three quick messages", { delivered: !!all, replied: !!allReplies, took_ms: Math.round(performance.now() - s4), notes: pendingNotes() });
    const merged = () => users().filter((u) => (u.match(/Reply with just the word/g) ?? []).length > 1);
    note("4 none merged", { ok: merged().length === 0, merged: merged() });

    // 4b. Five messages 150 ms apart: each must arrive on its own.
    await quiet();
    const words = ["kilo", "lima", "mike", "november", "oscar"];
    const s4b = performance.now();
    for (const w of words) { type(`Reply with just the word ${w}`); await sleep(150); }
    const five = await until(() => words.every((w) => users().some((u) => u.includes(w))), 120000);
    note("4b five fast messages", { delivered: !!five, separate: merged().length === 0, merged: merged(), took_ms: Math.round(performance.now() - s4b), notes: pendingNotes() });

    // 5. Switch to the terminal and back.
    await quiet();
    await tabs.setView(t, "terminal"); await sleep(500); await tabs.setView(t, "chat");
    await roundTrip("switched", "5 after switching views");

    // 6. Claude not running: a message must start it and arrive, never be typed into the shell.
    await quiet();
    await invoke("pty_write", { id: t.ptyId, data: "/exit" }); await sleep(300); await invoke("pty_write", { id: t.ptyId, data: "\r" });
    const exited = await until(() => t.kind === "shell", 20000);
    note("6 claude exited", { ok: !!exited });
    await sleep(1500);
    const ok6 = await roundTrip("restarted", "6 message while Claude is not running");
    note("6 shell untouched", { ok: !/command not found: Reply/.test(allText(t)), delivered: ok6 });

    // 7. Images: paste one (the test put a picture on the clipboard), ask what it says.
    await quiet();
    input.focus(); input.value = "";
    let how = "paste event";
    try {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "x.png", { type: "image/png" }));
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch { how = "no paste event"; }
    let pasted = await until(() => /pasted-[^ ]+\.png/.test(input.value), 6000);
    if (!pasted) {
      how += " (fell back to clipboard_image)";
      const p = await invoke<string>("clipboard_image").catch((e) => "ERR " + e);
      input.value = p + " ";
      pasted = /pasted-[^ ]+\.png/.test(p);
    }
    note("7 image pasted into the box", { ok: !!pasted, how, box: input.value.slice(-80) });
    if (pasted) {
      input.value += "What is the big heading at the top of this image? Reply with just the heading.";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const r = await until(() => replies().some((x) => /weekly/i.test(x)), 60000);
      note("7 Claude read the pasted image", { ok: !!r, lastUser: el.querySelector(".chat-feed > .chat-user:last-of-type")?.textContent?.slice(0, 120), lastReply: replies().slice(-1)[0]?.slice(0, 120) });
    }

    // 8. A file dropped on the chat (main.ts hands Finder drops on the chat to its box).
    await quiet();
    input.value = "";
    input.dispatchEvent(new CustomEvent("fawn:drop", { detail: ["/tmp/fawn-render/txt1.png"] }));
    const dropped = await until(() => /txt1\.png/.test(input.value), 5000);
    note("8 dropped file goes into the box", { ok: !!dropped, box: input.value.slice(-80) });
    if (dropped) {
      input.value += "What is the big heading at the top of this image? Reply with just the heading.";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const n = replies().length;
      const r = await until(() => replies().length > n && /weekly/i.test(replies().slice(-1)[0] ?? ""), 60000);
      note("8 Claude read the dropped image", { ok: !!r, lastReply: replies().slice(-1)[0]?.slice(0, 120) });
    }
  } catch (e) {
    note("error", { error: String(e) });
  }
  if (tab) note("terminal screen", { screen: rows(tab, 24) });
  await invoke("selftest_report", { text: JSON.stringify(log, null, 1) });
  if (tab) { await invoke("pty_write", { id: tab.ptyId, data: "\x03" }); await sleep(400); await invoke("pty_write", { id: tab.ptyId, data: "\x03" }); await sleep(800); }
  void invoke("quit_app");
}

/** Quick commands (the buttons under the terminals) sent while the chat view is open. */
async function commands(tabs: Tabs, dir: string, note: (w: string, e?: Record<string, unknown>) => void, rows: (t: Tab, n?: number) => string[], log: Record<string, unknown>[]) {
  let t: Tab | null = null;
  try {
    const ws = tabs.addWorkspace("selftest", dir);
    t = await tabs.open(dir, "claude", true, ws, "new");
    const tab = t;
    await tabs.setView(tab, "chat");
    const el = (await until(() => tab.chat?.el, 5000))!;
    const feedText = () => el.querySelector(".chat-feed")?.textContent ?? "";
    await until(() => tab.kind === "claude", 30000);
    const trust = await until(() => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => /trust/i.test(b.textContent ?? "")), 20000);
    trust?.click();
    await until(() => !el.querySelector(".chat-ask") && performance.now() - tab.lastOutput > 1500, 20000);
    await sleep(1500);
    for (const cmd of ["/hello", "/usage", "/clear", "/hello"]) {
      const before = feedText();
      tabs.send(cmd);
      await sleep(cmd === "/hello" ? 9000 : 4000);
      note(`quick command ${cmd}`, {
        feedChanged: feedText() !== before,
        feedTail: feedText().slice(-160),
        live: el.querySelector(".chat-live")?.textContent?.slice(0, 160),
        state: el.querySelector(".chat-state")?.textContent,
        screen: rows(tab, 16),
      });
      if (cmd === "/usage") {
        const card = el.querySelector(".chat-panel");
        note("usage panel in chat", { shown: !!card, text: card?.querySelector("pre")?.textContent?.slice(0, 120) });
        [...el.querySelectorAll<HTMLButtonElement>(".chat-panel button")].find((b) => /close/i.test(b.textContent ?? ""))?.click();
        note("usage panel closed", { ok: !!(await until(() => !el.querySelector(".chat-panel"), 5000)) });
      }
    }
    // Files named in a reply become links: click previews, right-click opens the file menu.
    const menuCalls: string[] = [], opened: string[] = [];
    tabs.onFileMenu = (p) => menuCalls.push(p);
    const prevOpen = tabs.onFileLink;
    tabs.onFileLink = (p) => opened.push(p);
    {
      const input = el.querySelector<HTMLTextAreaElement>(".chat-input")!;
      input.value = `Reply with exactly this line and nothing else: See \`hello.txt\` and ${dir}/hello.txt for details.`;
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const links = await until(() => { const l = [...el.querySelectorAll<HTMLElement>(".chat-md .chat-link")]; return l.length >= 2 ? l : null; }, 40000);
      note("file links in a reply", { count: links?.length ?? 0, paths: links?.map((l) => l.dataset.path) });
      if (links) {
        links[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        links[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await sleep(200);
        note("right-click and click on a file", { menuFor: menuCalls, previewed: opened });
      }
    }
    tabs.onFileLink = prevOpen;

    // A message written while a panel is open: the panel closes and the message arrives.
    tabs.send("/usage");
    await until(() => el.querySelector(".chat-panel"), 6000);
    const input = el.querySelector<HTMLTextAreaElement>(".chat-input")!;
    input.value = "Reply with just the word panelgone";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const got = await until(() => [...el.querySelectorAll(".chat-md")].some((r) => /panelgone/i.test(r.textContent ?? "")), 40000);
    note("message while a panel is open", { delivered: !!got, panelLeft: !!el.querySelector(".chat-panel") });
  } catch (e) { note("error", { error: String(e) }); }
  await invoke("selftest_report", { text: JSON.stringify(log, null, 1) });
  if (t) { await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(400); await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(800); }
  void invoke("quit_app");
}

/** Claude's multiple-choice question (AskUserQuestion): what the screen shows, and answering in your own words. */
async function askProbe(tabs: Tabs, dir: string, note: (w: string, e?: Record<string, unknown>) => void, rows: (t: Tab, n?: number) => string[], log: Record<string, unknown>[]) {
  let t: Tab | null = null;
  try {
    const ws = tabs.addWorkspace("selftest", dir);
    t = await tabs.open(dir, "claude", true, ws, "new");
    const tab = t;
    await tabs.setView(tab, "chat");
    const el = (await until(() => tab.chat?.el, 5000))!;
    await until(() => tab.kind === "claude", 30000);
    const trust = await until(() => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => /trust/i.test(b.textContent ?? "")), 20000);
    trust?.click();
    await until(() => !el.querySelector(".chat-ask") && performance.now() - tab.lastOutput > 1500, 20000);
    const input = el.querySelector<HTMLTextAreaElement>(".chat-input")!;
    input.value = "Use the AskUserQuestion tool now to ask me one question: which color do I like, with the options Red and Blue. After I answer, reply with just my answer in capital letters.";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const card = await until(() => el.querySelector(".chat-ask") || /Type something/.test(rows(tab, 40).join("\n")), 60000);
    await sleep(1500);
    {
      const b = tab.term.buffer.active, raw: string[] = [];
      for (let y = b.baseY; y < b.baseY + tab.term.rows; y++) raw.push(b.getLine(y)?.translateToString(true) ?? "");
      const { screenMenu } = await import("./reply");
      note("raw screen + parser", { raw: raw.slice(-40), parsed: screenMenu(raw.slice(-40)), live: el.querySelector(".chat-live")?.innerHTML.slice(0, 300), state: el.querySelector(".chat-state")?.textContent });
    }
    note("question on screen", { card: !!card, question: el.querySelector(".chat-ask-q")?.textContent, buttons: [...el.querySelectorAll(".chat-ask-opts button")].map((b) => b.textContent), screen: rows(tab, 30) });
    const free = [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => /type|other|own/i.test(b.textContent ?? ""));
    note("free text option", { found: !!free, label: free?.textContent });
    // Answer in our own words from the chat's message box.
    input.value = "green please";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await sleep(2500);
    note("after typing an answer", { box: input.value, state: el.querySelector(".chat-state")?.textContent, screen: rows(tab, 24) });
    const r = await until(() => [...el.querySelectorAll(".chat-md")].some((x) => /GREEN/.test(x.textContent ?? "")), 40000);
    note("claude got the typed answer", { ok: !!r, lastReply: [...el.querySelectorAll(".chat-md")].slice(-1)[0]?.textContent?.slice(0, 120), card: [...el.querySelectorAll(".chat-answered")].map((c) => c.textContent), screen: r ? undefined : rows(tab, 24) });
    // A second question, answered with a button.
    await until(() => !el.querySelector(".chat-ask") && performance.now() - tab.lastOutput > 1500, 20000);
    input.value = "Use the AskUserQuestion tool again: which fruit do I like, options Apple and Banana. Then reply with just my answer in capital letters.";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const banana = await until(() => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => b.textContent === "Banana"), 60000);
    note("second question", { buttons: [...el.querySelectorAll(".chat-ask-opts button")].map((b) => b.textContent) });
    banana?.click();
    const r2 = await until(() => [...el.querySelectorAll(".chat-md")].some((x) => /BANANA/.test(x.textContent ?? "")), 40000);
    note("claude got the clicked answer", { ok: !!r2, card: [...el.querySelectorAll(".chat-answered")].map((c) => c.textContent), screen: r2 ? undefined : rows(tab, 24) });
  } catch (e) { note("error", { error: String(e) }); }
  await invoke("selftest_report", { text: JSON.stringify(log, null, 1) });
  if (t) { await invoke("pty_write", { id: t.ptyId, data: "\x1b" }); await sleep(300); await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(400); await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(800); }
  void invoke("quit_app");
}

/** How Claude lets you edit: a queued message (↑) and an earlier message (Esc Esc, rewind). Probe only: logs screens. */
async function rewindProbe(tabs: Tabs, dir: string, note: (w: string, e?: Record<string, unknown>) => void, _rows: (t: Tab, n?: number) => string[], log: Record<string, unknown>[]) {
  let t: Tab | null = null;
  const screen = (tab: Tab) => { const b = tab.term.buffer.active, raw: string[] = []; for (let y = b.baseY; y < b.baseY + tab.term.rows; y++) raw.push(b.getLine(y)?.translateToString(true) ?? ""); while (raw.length && !raw[raw.length - 1].trim()) raw.pop(); return raw.slice(-34); };
  const key = (tab: Tab, d: string) => invoke("pty_write", { id: tab.ptyId, data: d });
  try {
    const ws = tabs.addWorkspace("selftest", dir);
    t = await tabs.open(dir, "claude", true, ws, "new");
    const tab = t;
    await until(() => tab.kind === "claude", 30000);
    await sleep(4000);
    await key(tab, "\x1b[B"); await sleep(300); await key(tab, "\r"); // trust: Yes
    await sleep(4000);
    const say = async (text: string) => { await key(tab, "\x1b[200~" + text + "\x1b[201~"); await sleep(150); await key(tab, "\r"); };
    await say("Reply with just the word first"); await sleep(6000);
    await say("Reply with just the word second"); await sleep(6000);
    // A: queue a message while Claude works, then press Up.
    await say("Use the Bash tool to run: sleep 12. Then reply with just: slept");
    await sleep(3000);
    await say("Reply with just the word queued-one");
    await sleep(1200);
    note("A queued, screen", { screen: screen(tab) });
    await key(tab, "\x1b[A"); await sleep(1200);
    note("A after Up", { screen: screen(tab) });
    await key(tab, "\x15"); await sleep(300); // clear the line (Ctrl-U)
    note("A after Ctrl-U", { screen: screen(tab) });
    await sleep(15000);
    note("A after the work", { screen: screen(tab) });
    // B: rewind.
    await key(tab, "\x1b"); await sleep(250); await key(tab, "\x1b"); await sleep(1500);
    note("B Esc Esc", { screen: screen(tab) });
    await key(tab, "\x1b[A"); await sleep(400);
    note("B up once", { screen: screen(tab) });
    await key(tab, "\r"); await sleep(1500);
    note("B after Enter", { screen: screen(tab) });
    await key(tab, "\r"); await sleep(2000);
    note("B after second Enter", { screen: screen(tab) });
  } catch (e) { note("error", { error: String(e) }); }
  await invoke("selftest_report", { text: JSON.stringify(log, null, 1) });
  if (t) { await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(400); await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(800); }
  void invoke("quit_app");
}

/** Editing in the chat: a queued message (Edit, Remove) and one Claude already answered (rewind). */
async function editSuite(tabs: Tabs, dir: string, note: (w: string, e?: Record<string, unknown>) => void, rows: (t: Tab, n?: number) => string[], log: Record<string, unknown>[]) {
  let t: Tab | null = null;
  try {
    const ws = tabs.addWorkspace("selftest", dir);
    t = await tabs.open(dir, "claude", true, ws, "new");
    const tab = t;
    await tabs.setView(tab, "chat");
    const el = (await until(() => tab.chat?.el, 5000))!;
    const input = el.querySelector<HTMLTextAreaElement>(".chat-input")!;
    const type = (text: string) => { input.value = text; input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); };
    const users = () => [...el.querySelectorAll(".chat-feed .chat-user:not(.pending):not(.rewound)")].map((u) => (u.firstChild?.textContent ?? "").trim());
    const replies = () => [...el.querySelectorAll(".chat-feed .chat-md:not(.rewound)")].map((u) => (u.textContent ?? "").trim().toLowerCase());
    const quiet = () => until(() => tab.kind === "claude" && performance.now() - tab.lastOutput > 1500 && !el.querySelector(".chat-ask") && !el.querySelector(".chat-user.pending"), 40000);
    await until(() => tab.kind === "claude", 30000);
    const trust = await until(() => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => /trust/i.test(b.textContent ?? "")), 20000);
    trust?.click();
    note("0 trust", { clicked: !!trust, gone: !!(await until(() => !el.querySelector(".chat-ask"), 8000)) });
    await quiet();
    type("Reply with just the word first"); await until(() => replies().includes("first"), 30000); await quiet();
    type("Reply with just the word second"); await until(() => replies().includes("second"), 30000); await quiet();

    // 1. Queue two messages while Claude works, edit the first.
    type("Use the Bash tool to run: sleep 15. Then reply with just: slept");
    await sleep(3500);
    type("Reply with just the word queued-a");
    await sleep(600);
    type("Reply with just the word queued-b");
    const editA = await until(() => { const w = [...el.querySelectorAll(".chat-user-wrap")].find((x) => x.textContent?.includes("queued-a") && /Waiting/.test(x.textContent)); return w?.querySelector<HTMLButtonElement>(".chat-pending-note button"); }, 8000);
    note("1 queued shows Edit", { ok: !!editA, notes: [...el.querySelectorAll(".chat-pending-note")].map((n) => n.textContent) });
    editA?.click();
    const back = await until(() => input.value.includes("queued-a"), 5000);
    note("1 Edit brings it back to the box", { ok: !!back, box: input.value });
    if (back) type("Reply with just the word edited-a");
    await until(() => replies().some((r) => r.includes("edited-a")) && replies().some((r) => r.includes("queued-b")), 60000);
    await quiet();
    note("1 result", { users: users().slice(-4), originalSent: users().some((u) => u.endsWith("queued-a")), editedSent: users().some((u) => u.endsWith("edited-a")), otherKept: users().some((u) => u.endsWith("queued-b")) });

    // 2. Remove a queued message.
    type("Use the Bash tool to run: sleep 12. Then reply with just: slept2");
    await sleep(3500);
    type("Reply with just the word removed-c");
    const rm = await until(() => { const w = [...el.querySelectorAll(".chat-user-wrap")].find((x) => x.textContent?.includes("removed-c") && /Waiting/.test(x.textContent)); return [...(w?.querySelectorAll<HTMLButtonElement>(".chat-pending-note button") ?? [])].find((b) => b.textContent === "Remove"); }, 8000);
    rm?.click();
    await until(() => replies().some((r) => r.includes("slept2")), 40000);
    await sleep(4000); await quiet();
    note("2 removed message never sent", { ok: !!rm && !users().some((u) => u.includes("removed-c")), users: users().slice(-3) });

    // 2b. Send now: hands a waiting message to Claude before its turn ends.
    type("Use the Bash tool to run: sleep 10. Then reply with just: slept3");
    await sleep(3500);
    type("Reply with just the word now-d");
    const nowBtn = await until(() => { const w = [...el.querySelectorAll(".chat-user-wrap")].find((x) => x.textContent?.includes("now-d") && /Waiting/.test(x.textContent)); return [...(w?.querySelectorAll<HTMLButtonElement>(".chat-pending-note button") ?? [])].find((b) => b.textContent === "Send now"); }, 8000);
    nowBtn?.click();
    const queuedNote = await until(() => [...el.querySelectorAll(".chat-pending-note")].some((n) => /Queued/.test(n.textContent ?? "")) || users().some((u) => u.includes("now-d")), 6000);
    await until(() => replies().some((r) => r.includes("now-d")), 40000);
    await quiet();
    note("2b send now", { clicked: !!nowBtn, handedToClaude: !!queuedNote, delivered: users().some((u) => u.includes("now-d")) });

    // 3. Edit a message Claude already answered (rewind).
    const target = [...el.querySelectorAll<HTMLElement>(".chat-feed .chat-user")].find((u) => u.firstChild?.textContent?.trim() === "Reply with just the word second");
    target?.querySelector<HTMLButtonElement>(".chat-edit")?.click();
    const restore = await until(() => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => /^restore conversation$/i.test(b.textContent ?? "")), 15000);
    note("3 rewind menu", { shown: !!restore, question: el.querySelector(".chat-ask-q")?.textContent, options: [...el.querySelectorAll(".chat-ask-opts button")].map((b) => b.textContent), state: el.querySelector(".chat-state")?.textContent, screen: restore ? undefined : rows(tab, 26) });
    restore?.click();
    const back3 = await until(() => input.value === "Reply with just the word second", 10000);
    note("3 message back in the box", { ok: !!back3, box: input.value, screen: back3 ? undefined : rows(tab, 20) });
    if (back3) type("Reply with just the word second-edited");
    await until(() => replies().some((r) => r.includes("second-edited")), 40000);
    await sleep(2500);
    note("3 conversation after the edit", { users: users(), replies: replies() });
  } catch (e) { note("error", { error: String(e) }); }
  await invoke("selftest_report", { text: JSON.stringify(log, null, 1) });
  if (t) { await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(400); await invoke("pty_write", { id: t.ptyId, data: "\x03" }); await sleep(800); }
  void invoke("quit_app");
}

/**
 * A realistic scene for screenshots while styling: a Claude chat with tool steps and a file in the
 * preview. Stays open, and takes simple commands from /tmp/fawn-shot-cmd.txt (one per write):
 * "chat", "terminal", "open <path>", "palette", "close".
 */
async function shotScene(tabs: Tabs, dir: string, note: (w: string, e?: Record<string, unknown>) => void, log: Record<string, unknown>[]) {
  const { update } = await import("./settings");
  update({ restoreSession: "always" }); // a reload while styling comes back to the same scene
  try {
    let t = tabs.workspaces.length > 1 ? tabs.tabs.find((x) => x.launched === "claude") ?? null : null;
    if (!t) {
      const ws = tabs.addWorkspace("ford", dir);
      tabs.addWorkspace("koc-holding", dir + "/etl", false);
      tabs.addWorkspace("datahub", dir + "/tests", false);
      t = await tabs.open(dir, "claude", true, ws, "new");
      t.name = "Yasal çalışma";
      await tabs.setView(t, "chat");
      const el = (await until(() => t!.chat?.el, 5000))!;
      await until(() => t!.kind === "claude", 30000);
      (await until(() => [...el.querySelectorAll<HTMLButtonElement>(".chat-ask-opts button")].find((b) => /trust/i.test(b.textContent ?? "")), 20000))?.click();
      await until(() => !el.querySelector(".chat-ask") && performance.now() - t!.lastOutput > 1500, 30000);
      const input = el.querySelector<HTMLTextAreaElement>(".chat-input")!;
      input.value = "In etl/fm_rules.py, weekend days that are also holidays are counted twice in extra_hours. Read the file, fix it so each day counts once, then run: python3 tests/test_fm_rules.py. Reply in Turkish, two short sentences.";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await until(() => !el.querySelector(".chat-user.pending") && performance.now() - t!.lastOutput > 4000 && [...el.querySelectorAll(".chat-md")].length > 0, 120000);
      tabs.onFileLink(dir + "/etl/fm_rules.py", 0);
    }
    note("scene ready");
  } catch (e) { note("error", { error: String(e) }); }
  await invoke("selftest_report", { text: JSON.stringify(log, null, 1) });
  let last = "";
  for (;;) {
    await sleep(700);
    const c = await invoke<{ content?: string }>("read_text", { path: "/tmp/fawn-shot-cmd.txt" }).then((r) => (r.content ?? "").trim()).catch(() => "");
    if (!c || c === last) continue;
    last = c;
    const [cmd, ...rest] = c.replace(/^\d+\s+/, "").split(" ");
    const t = tabs.active;
    if (cmd === "chat" && t) await tabs.setView(t, "chat");
    if (cmd === "terminal" && t) await tabs.setView(t, "terminal");
    if (cmd === "open") tabs.onFileLink(rest.join(" "), 0);
    if (cmd === "palette") window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", metaKey: true, bubbles: true }));
    if (cmd === "close") (await import("./palette")).close();
    if (cmd === "click") (document.querySelector(rest.join(" ")) as HTMLElement | null)?.click();
    if (cmd === "pastelong" && t?.chat) {
      const input = t.chat.el.querySelector<HTMLTextAreaElement>(".chat-input")!;
      const text = Array.from({ length: 240 }, (_, i) => `2026-12-18 17:${String(i % 60).padStart(2, "0")} INFO etl.run step ${i}: ok`).join("\n");
      const dt = { getData: (k: string) => (k === "text/plain" ? text : ""), items: [] };
      input.focus();
      // WebKit drops clipboardData given to a made-up event: hang it on the event instead.
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: dt });
      input.dispatchEvent(ev);
      input.value = "Bu logda hata var mı?";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (cmd === "usage") {
      const u = await invoke("claude_usage").catch((e) => String(e));
      await invoke("selftest_report", { text: JSON.stringify({ u, cls: document.getElementById("usage")?.className, h: document.getElementById("usage")?.getBoundingClientRect().height }) });
    }
    if (cmd === "find" && t?.chat) {
      const input = t.chat.el.querySelector<HTMLTextAreaElement>(".chat-input")!;
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: true, bubbles: true, cancelable: true }));
      const f = t.chat.el.querySelector<HTMLInputElement>(".chat-find-input")!;
      f.value = rest.join(" ");
      f.dispatchEvent(new Event("input"));
      await invoke("selftest_report", { text: JSON.stringify({ open: !t.chat.el.querySelector(".chat-find")!.classList.contains("hidden"), count: t.chat.el.querySelector(".chat-find-count")?.textContent, hl: CSS.highlights?.has("chat-find") }) });
    }
    // "select <text>": select its first appearance in the chat, as if with the mouse
    if (cmd === "select" && t?.chat) {
      const q = rest.join(" "), feed = t.chat.el.querySelector(".chat-feed")!;
      const walk = document.createTreeWalker(feed, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const i = (n.textContent ?? "").indexOf(q);
        if (i < 0) continue;
        const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + q.length);
        getSelection()!.removeAllRanges(); getSelection()!.addRange(r);
        break;
      }
      feed.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    }
    if (cmd === "pdf" && t?.chat) void t.chat.exportPdf().catch((e) => invoke("selftest_report", { text: "pdf error: " + String(e) }));
    // "held": why a waiting message is still waiting (Claude's status, menu, panel, the screen's foot)
    if (cmd === "held" && t?.chat) {
      const c = t.chat as unknown as { working(): boolean; claudeStatus: string | null; host: { menu(): unknown; panel(): unknown; rows(n?: number): string[] } };
      await invoke("selftest_report", { text: JSON.stringify({ at: Math.round(performance.now()), working: c.working(), status: c.claudeStatus, menu: c.host.menu(), panel: c.host.panel(), held: t.chat.el.querySelectorAll(".chat-user.held").length, rows: c.host.rows(10) }) });
    }
    if (cmd === "savecmd") tabs.saveCommand(rest.join(" "), tabs.activeWs);
    if (cmd === "chatstate" && t?.chat) {
      const q = (s: string) => t.chat!.el.querySelector<HTMLElement>(s);
      await invoke("selftest_report", { text: JSON.stringify({ send: q(".chat-send")?.className, sendTitle: q(".chat-send")?.title, ctx: q(".chat-ctx")?.className, ctxTitle: q(".chat-ctx")?.title, quote: q(".chat-quote")?.className, chips: [...t.chat.el.querySelectorAll(".paste-chip")].map((c) => c.textContent) }) });
    }
    if (cmd === "probe") {
      const pick = (q: string) => { const e = document.querySelector(q); return e ? getComputedStyle(e).fontFamily : "(none)"; };
      await invoke("selftest_report", { text: JSON.stringify({ font: document.documentElement.dataset.font ?? "", root: getComputedStyle(document.documentElement).fontFamily, sans: getComputedStyle(document.documentElement).getPropertyValue("--sans"), body: pick("body"), tab: pick("#tabstrip .tname"), term: pick(".term-row .tname"), chat: pick(".chat-md") }, null, 1) });
    }
    if (cmd === "font") { if (rest[0] === "default") delete document.documentElement.dataset.font; else document.documentElement.dataset.font = rest[0]; }
    if (cmd === "say" && t?.chat) {
      const input = t.chat.el.querySelector<HTMLTextAreaElement>(".chat-input")!;
      input.value = rest.join(" ");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }
    if (cmd === "type" && t?.chat) { const input = t.chat.el.querySelector<HTMLTextAreaElement>(".chat-input")!; input.focus(); input.value = rest.join(" "); input.dispatchEvent(new Event("input", { bubbles: true })); }
    // "key , meta" / "key l meta shift": a shortcut, as if typed
    if (cmd === "key") {
      const [k, ...mods] = rest;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: /^[a-z]$/i.test(k) ? "Key" + k.toUpperCase() : /^[0-9]$/.test(k) ? "Digit" + k : k === "," ? "Comma" : k === "." ? "Period" : k, metaKey: mods.includes("meta"), shiftKey: mods.includes("shift"), bubbles: true }));
    }
  }
}
