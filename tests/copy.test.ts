import { describe, it, expect } from "vitest";
import { smartJoin, dedent, Row } from "../src/copy";

const COLS = 40;
/** Build rows the way the terminal reports them. */
function rows(lines: string[], wrapped: number[] = []): Row[] {
  return lines.map((text, i) => ({ text, wrapped: wrapped.includes(i), full: text.replace(/\s+$/, "").length }));
}

describe("smartJoin", () => {
  it("joins a code line the app hard-wrapped at the right edge", () => {
    const r = rows([
      "  result = compute_everything(alpha, be", // 39 chars: touches the edge
      "  ta, gamma)",
      "  print(result)",
    ]);
    expect(smartJoin(r, COLS)).toBe("result = compute_everything(alpha, beta, gamma)\nprint(result)");
  });

  it("keeps real line breaks of short lines", () => {
    const r = rows(["  def f():", "      return 1", "", "  f()"]);
    expect(smartJoin(r, COLS)).toBe("def f():\n    return 1\n\nf()");
  });

  it("keeps the space when the break fell on a space", () => {
    const r = rows(["  this sentence is long enough to wrap ", "  around"]);
    r[0].full = 39;
    expect(smartJoin(r, COLS)).toBe("this sentence is long enough to wrap around");
  });

  it("treats the terminal's own soft wraps as one line", () => {
    const r = rows(["abc", "def"], [1]);
    expect(smartJoin(r, COLS)).toBe("abcdef");
  });

  it("does not glue a full-width line to a following blank line", () => {
    const r = rows(["x".repeat(39), "", "next"]);
    expect(smartJoin(r, COLS)).toBe("x".repeat(39) + "\n\nnext");
  });

  it("strips trailing spaces and the shared margin", () => {
    const r = rows(["    a = 1   ", "    b = 2   "]);
    expect(smartJoin(r, COLS)).toBe("a = 1\nb = 2");
  });

  it("returns empty for nothing selected", () => {
    expect(smartJoin([], COLS)).toBe("");
  });
});

describe("dedent", () => {
  it("removes only the common indent", () => {
    expect(dedent(["  a", "    b", "", "  c"])).toEqual(["a", "  b", "", "c"]);
  });
});
