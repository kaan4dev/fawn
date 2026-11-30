import { describe, it, expect } from "vitest";
import { parsePrompts, promptVars, fillPrompt, openTasks } from "../src/promptlib";

describe("prompt library", () => {
  const md = "# Prompts\nintro text\n\n## Review\nReview {{file}}.\n\n## Empty\n\n## Tests\nWrite tests for {{ what }} in {{file}}.\nRun them.\n";
  it("reads headings as prompts and skips empty ones", () => {
    expect(parsePrompts(md)).toEqual([
      { name: "Review", body: "Review {{file}}." },
      { name: "Tests", body: "Write tests for {{ what }} in {{file}}.\nRun them." },
    ]);
  });
  it("lists placeholders once, in order", () => {
    expect(promptVars("{{what}} in {{file}} and {{ what }}")).toEqual(["what", "file"]);
  });
  it("fills placeholders and leaves unknown ones", () => {
    expect(fillPrompt("Fix {{ file }} for {{who}}", { file: "etl.py" })).toBe("Fix etl.py for {{who}}");
  });
});

describe("open tasks in notes", () => {
  it("finds unticked tasks only", () => {
    expect(openTasks("- [ ] check ETL\n- [x] done\n  * [ ] nested task\ntext\n+ [ ]  spaced ")).toEqual(["check ETL", "nested task", "spaced"]);
  });
});
