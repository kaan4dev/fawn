import { describe, expect, it } from "vitest";
import { screenMenu, menuKeys, screenAsk } from "../src/reply";

const TRUST = [
  "────────────────────────────────────────────────────────────────",
  " Accessing workspace:",
  " /private/tmp/fawn-chattest/e2e",
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your",
  " team). If not, take a moment to review what's in this folder first.",
  " Claude Code'll be able to read, edit, and execute files here.",
  " Security guide",
  " ❯ No, exit",
  "   Yes, I trust this folder",
  " Enter to confirm · Esc to cancel",
];

describe("screenMenu", () => {
  it("reads a numbered permission prompt", () => {
    const m = screenMenu([
      "────────────────────────────────",
      " Bash command",
      "",
      "   python etl/run.py --dry-run",
      "   Run the ETL without writing",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again for python commands in /x",
      "   3. No, and tell Claude what to do differently (esc)",
      "",
    ]);
    expect(m?.question).toBe("Do you want to proceed?");
    expect(m?.numbered).toBe(true);
    expect(m?.options.map((o) => o.label)).toEqual(["Yes", "Yes, and don't ask again for python commands in /x", "No, and tell Claude what to do differently (esc)"]);
    expect(m?.options[0].picked).toBe(true);
    expect(m?.detail.join("\n")).toContain("python etl/run.py --dry-run");
  });
  it("reads a menu without numbers (the folder trust question)", () => {
    const m = screenMenu(TRUST)!;
    expect(m.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(m.options[0].picked).toBe(true);
    expect(m.numbered).toBe(false);
    expect(screenAsk(TRUST)).not.toBe("");
    expect(menuKeys(m, 1)).toEqual(["\x1b[B", "\r"]);
    expect(menuKeys(m, 0)).toEqual(["\r"]);
  });
  it("is not fooled by Claude's message box", () => {
    expect(screenMenu(["───────────────", "❯ Reply with just one", "───────────────", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"])).toBeNull();
    expect(screenMenu(["> hello", "1. not a menu"])).toBeNull();
  });
});

import { screenPanel } from "../src/reply";
describe("screenPanel", () => {
  it("reads the /usage panel", () => {
    const p = screenPanel([
      "❯ /usage",
      "────────────────────────────────────────",
      "▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔",
      "  Estimated cost:         $0.0025",
      "  Total duration (API):   0s",
      "  Usage by model:",
      "  ←/→ to switch · r to retry · d to show day · Esc to close",
    ]);
    expect(p?.lines[0]).toBe("Estimated cost:         $0.0025");
    expect(p?.lines.length).toBe(3);
    expect(p?.footer).toContain("Esc to close");
  });
  it("is not a working Claude or a menu", () => {
    expect(screenPanel(["✻ Thinking… (3s · esc to interrupt)"])).toBeNull();
    expect(screenPanel([" Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel"])).toBeNull();
  });
});

import { freeTextOption } from "../src/reply";
describe("Claude's multiple-choice question", () => {
  const Q = [
    "❯ Use the AskUserQuestion tool now",
    "──────────────────────────────────────────",
    " ☐ Color ",
    "",
    "Which color do I like?",
    "",
    "❯ 1. Red",
    "     Red",
    "  2. Blue",
    "     Blue",
    "  3. Type something.",
    "──────────────────────────────────────────",
    "  4. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ];
  it("reads all options, also below the rule", () => {
    const m = screenMenu(Q)!;
    expect(m.question).toBe("Which color do I like?");
    expect(m.options.map((o) => o.label)).toEqual(["Red", "Blue", "Type something.", "Chat about this"]);
    expect(freeTextOption(m)).toBe(2);
    expect(menuKeys(m, 3)).toEqual(["\x1b[B", "\x1b[B", "\x1b[B", "\r"]);
  });
});

import { inputBoxText } from "../src/reply";
describe("inputBoxText", () => {
  it("reads Claude's message box", () => {
    expect(inputBoxText(["⏺ one", "──────────", "❯ Reply with just", "  the word beta", "──────────", "  ⏵⏵ auto mode on"])).toBe("Reply with just the word beta");
    expect(inputBoxText(["──────────", "❯ ", "──────────"])).toBe("");
    expect(inputBoxText(["❯ 1. Yes", "  2. No"])).toBeNull();
  });
});

describe("menus without key help", () => {
  it("reads Claude's rewind confirmation", () => {
    const m = screenMenu([
      "⏺ now-d",
      "▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔",
      "  Rewind",
      "  Restore to the point before you sent this message:",
      "  │ Reply with just the word second",
      "  The conversation goes back to before this message.",
      "  ❯ 1. Restore conversation",
      "    2. Summarize from here",
      "    3. Summarize up to here",
      "    4. Never mind",
      "",
    ])!;
    expect(m.options.map((o) => o.label)).toEqual(["Restore conversation", "Summarize from here", "Summarize up to here", "Never mind"]);
  });
  it("does not take a numbered list in Claude's reply for a menu", () => {
    expect(screenMenu(["⏺ Steps:", "  ❯ 1. Build", "    2. Test", "", "──────", "❯ ", "──────"])).toBeNull();
    expect(screenMenu(["⏺ Steps:", "  1. Build", "  2. Test"])).toBeNull();
  });
});
