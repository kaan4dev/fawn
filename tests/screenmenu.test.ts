import { describe, expect, it } from "vitest";
import { screenMenu } from "../src/reply";

describe("screenMenu", () => {
  it("reads a permission prompt", () => {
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
    expect(m?.options.map((o) => o.n)).toEqual(["1", "2", "3"]);
    expect(m?.options[0].picked).toBe(true);
    expect(m?.detail.join("\n")).toContain("python etl/run.py --dry-run");
  });
  it("is null without a menu", () => {
    expect(screenMenu(["> hello", "1. not a menu"])).toBeNull();
  });
});
