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
