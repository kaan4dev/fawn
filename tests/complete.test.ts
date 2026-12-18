import { describe, expect, it } from "vitest";
import { tokenAt, rankCommands } from "../src/complete";

describe("completion", () => {
  it("finds the token at the caret", () => {
    expect(tokenAt("/pa", 3)).toEqual({ kind: "/", query: "pa", from: 0 });
    expect(tokenAt("look at /pa", 11)).toBeNull(); // commands only at the start
    expect(tokenAt("fix @etl/fm", 11)).toEqual({ kind: "@", query: "etl/fm", from: 4 });
    expect(tokenAt("mail@host", 9)).toBeNull(); // not after a space
    expect(tokenAt("/park now", 9)).toBeNull();
  });
  it("ranks commands by name, then by words, then description", () => {
    const list = [
      { name: "park", description: "Save where we are", source: "project" },
      { name: "ops:deploy", description: "Ship to TEST", source: "project" },
      { name: "clear", description: "Start a new conversation", source: "builtin" },
    ];
    expect(rankCommands(list, "pa").map((c) => c.name)).toEqual(["park"]);
    expect(rankCommands(list, "de").map((c) => c.name)).toEqual(["ops:deploy"]);
    expect(rankCommands(list, "conv").map((c) => c.name)).toEqual(["clear"]);
  });
});
