import { describe, it, expect } from "vitest";
import { editPrompt, cleanAnswer } from "../src/inlineedit";

describe("edit with Claude", () => {
  it("marks the selection inside the whole file", () => {
    const doc = "a = 1\nb = 2\nc = 3\n";
    const p = editPrompt({ rel: "x.py", doc, from: 6, to: 12, instruction: " rename b to bee " });
    expect(p).toContain("Request: rename b to bee");
    expect(p).toContain("a = 1\n<<<SELECTION\nb = 2\n\nSELECTION>>>c = 3");
    expect(p).toContain("ONLY the new text that replaces the selection");
  });
  it("marks the cursor when nothing is selected", () => {
    expect(editPrompt({ rel: "x.py", doc: "ab", from: 1, to: 1, instruction: "x" })).toContain("a<<<CURSOR>>>b");
  });
  it("cleans the answer", () => {
    expect(cleanAnswer("```python\nbee = 2\n```", "b = 2\n")).toBe("bee = 2\n");
    expect(cleanAnswer("\n\nbee = 2  \n", "b = 2")).toBe("bee = 2");
    expect(cleanAnswer("    x = 1\n", "    y = 1\n")).toBe("    x = 1\n");
  });
});
