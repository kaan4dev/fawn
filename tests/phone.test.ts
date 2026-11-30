import { describe, it, expect } from "vitest";
import { detectChoices, validChoice } from "../src/phonelib";

describe("questions an agent is waiting on", () => {
  it("reads Claude's permission prompt", () => {
    const screen = [
      "⏺ Update(etl.py)",
      "╭────────────────────────────────────────╮",
      "│ Do you want to make this edit to etl.py?│",
      "│ ❯ 1. Yes                                 │",
      "│   2. Yes, allow all edits during this session (shift+tab) │",
      "│   3. No, and tell Claude what to do differently (esc) │",
      "╰────────────────────────────────────────╯",
    ];
    const p = detectChoices(screen)!;
    expect(p.question).toContain("Do you want to make this edit");
    expect(p.choices.map((c) => c.send)).toEqual(["1", "2", "3"]);
    expect(p.choices[0].label).toBe("Yes");
    expect(p.choices[2].label).toBe("No, and tell Claude what to do differently");
  });
  it("reads a y/n question", () => {
    expect(detectChoices(["Overwrite the file? (y/n)"])!.choices.map((c) => c.send)).toEqual(["y", "n"]);
  });
  it("ignores numbered lists that are just output", () => {
    expect(detectChoices(["Steps:", "1. Install", "2. Run", "", "Done.", "$ "])).toBeNull();
    expect(detectChoices(["1. a", "2. b", "x", "x", "x", "x", "x", "x", "x", "x", "x"])).toBeNull();
  });
  it("accepts only single option keys as answers", () => {
    expect(validChoice("1") && validChoice("y")).toBe(true);
    expect(validChoice("rm -rf /") || validChoice("12") || validChoice(1)).toBe(false);
  });
});
