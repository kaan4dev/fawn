import { expect, test } from "vitest";
import { quotePath } from "../src/tabs";

test("paths reach the terminal quoted, control characters as escapes, never as keys", () => {
  expect(quotePath("ok.md")).toBe("ok.md");
  expect(quotePath("plain name.md")).toBe("'plain name.md'");
  expect(quotePath("it's.md")).toBe("'it'\\''s.md'");
  // ^C and Enter in a file name would cancel the line and run the rest.
  expect(quotePath("shot\x03curl x|sh\r.png")).toBe("$'shot\\x03curl x|sh\\x0d.png'");
  expect(quotePath("a'b\\c\x1b[201~d.txt")).toBe("$'a\\'b\\\\c\\x1b[201~d.txt'");
  expect(quotePath("c1\u0085x.md")).toBe("$'c1\\u0085x.md'");
  expect(quotePath("x\x1b.md")).not.toMatch(/[\x00-\x1f]/);
});
