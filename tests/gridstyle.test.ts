import { describe, expect, it } from "vitest";
import { styleCss } from "../src/gridstyle";

describe("spreadsheet cell styles", () => {
  it("keeps font family names from adding CSS declarations", () => {
    const cell = { font: { name: 'Arial;color:red' }, fill: {}, alignment: {}, border: {} };
    expect(styleCss(cell as any, "text", {} as any)).toContain('font-family:"Arialcolorred",-apple-system,sans-serif;');
    expect(styleCss(cell as any, "text", {} as any)).not.toContain("color:red");
  });
});
