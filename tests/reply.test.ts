import { describe, expect, test } from "vitest";
import { questionOf, gist } from "../src/reply";

describe("agent replies", () => {
  test("a reply that ends on a question is a question for you", () => {
    expect(questionOf("Ekledim.\n\nPaleti de değiştireyim mi?")).toBe("Paleti de değiştireyim mi?");
    expect(questionOf("Done: 3 files.\n\nThe tests pass. **Which option do you prefer, A or B?**")).toBe("Which option do you prefer, A or B?");
    expect(questionOf("Report\n- a\n- b\n\nŞunu mu kastettin (koc-holding)?")).toBe("Şunu mu kastettin (koc-holding)?");
  });
  test("a question earlier in the reply, or none, is not", () => {
    expect(questionOf("Why did it fail? The path was wrong.\n\nFixed and pushed.")).toBe("");
    expect(questionOf("All done.")).toBe("");
    expect(questionOf("")).toBe("");
    expect(questionOf("Run this:\n\n```\nls ?\n```")).toBe("");
  });
  test("gist is the first sentence", () => {
    expect(gist("**Park tamam.** Açık kalan iki iş var.\n\nDetay")).toBe("Park tamam.");
  });
});
