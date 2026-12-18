import { describe, expect, it } from "vitest";
import { chatMarkdown } from "../src/chat";
import { mention } from "../src/attachfield";

describe("chatMarkdown", () => {
  it("writes your messages, answers and one line per tool", () => {
    const md = chatMarkdown([
      { k: "user", text: "Fix the test", images: 1 },
      { k: "tool", id: "1", name: "Read", input: { file_path: "/p/a.ts" } },
      { k: "tool", id: "2", name: "Bash", input: { command: "npm test\nmore" } },
      { k: "result", id: "2", err: false, text: "ok" },
      { k: "text", text: "Done." },
      { k: "end", ms: 20000 },
      { k: "user", text: "Thanks", images: 0 },
      { k: "user", text: "Again", images: 0 },
    ], "claude", "/p", new Date(2026, 11, 18, 9, 5));
    expect(md).toContain("# Conversation with Claude");
    expect(md).toContain("## You\n\nFix the test\n\n_1 image attached_\n\n## Claude\n\n- Read `/p/a.ts`\n- Ran `npm test`\n\nDone.\n\n_Worked for 20s_");
    expect(md.match(/## You/g)?.length).toBe(3);
    expect(md).not.toContain("ok");
  });
  it("keeps backticks in commands readable", () => {
    expect(chatMarkdown([{ k: "tool", id: "1", name: "Bash", input: { command: "echo `date`" } }], "codex", "/p", new Date())).toContain("## Codex\n\n- Ran `` echo `date` ``");
  });
});

describe("mention", () => {
  it("is relative inside the project and quoted with spaces", () => {
    expect(mention("/p/src/a.ts", "/p")).toBe("@src/a.ts");
    expect(mention("/p/src/a.ts", "/p/")).toBe("@src/a.ts");
    expect(mention("/other/my file.csv", "/p")).toBe('@"/other/my file.csv"');
    expect(mention("/pp/x", "/p")).toBe("@/pp/x");
  });
});

describe("chatMarkdown stop", () => {
  it("writes Stop as a note, not as your message", () => {
    const md = chatMarkdown([{ k: "user", text: "[Request interrupted by user]", images: 0 }], "claude", "/p", new Date());
    expect(md).toContain("_Stopped_");
    expect(md).not.toContain("## You");
  });
});
