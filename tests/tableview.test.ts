import { describe, expect, it } from "vitest";
import { cellNumber } from "../src/tableview";
describe("cellNumber", () => {
  it("reads numbers written either way", () => {
    expect(cellNumber("14.5")).toBe(14.5);
    expect(cellNumber("14,5")).toBe(14.5);
    expect(cellNumber("1.234,5")).toBe(1234.5);
    expect(cellNumber("1,234.5")).toBe(1234.5);
    expect(cellNumber("51516")).toBe(51516);
    expect(cellNumber("Üretim")).toBeNull();
    expect(cellNumber("")).toBeNull();
  });
});
