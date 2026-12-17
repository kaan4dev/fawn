import { describe, expect, it } from "vitest";
import { spinnerText } from "../src/chat";

describe("spinnerText", () => {
  it("reads what Claude is doing from its spinner line", () => {
    expect(spinnerText(["❯ hi", "✻ Thinking… (12s · ↓ 300 tokens · esc to interrupt)"])).toBe("Thinking… 12s · ↓ 300 tokens");
    expect(spinnerText(["✶ Flummoxing… (running UserPromptSubmit hook · 0s)"])).toBe("Flummoxing… 0s");
    expect(spinnerText(["✻ Baked for 1s · done 12:23 AM", "❯ "])).toBe("");
  });
});
