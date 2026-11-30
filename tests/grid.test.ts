import { describe, it, expect, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(), ask: vi.fn() }));
vi.mock("@tauri-apps/api/menu", () => ({ Menu: { new: vi.fn() } }));
import { colIndex, parseRef, fixFormat, themeColor } from "../src/gridlib";
import { parseNumber, shiftFormula } from "../src/grid";
import FormulaParser from "fast-formula-parser";
const SSF = (FormulaParser as any).SSF;

describe("references", () => {
  it("converts column names", () => {
    expect(["A", "Z", "AA", "AZ", "XFD"].map(colIndex)).toEqual([0, 25, 26, 51, 16383]);
  });
  it("parses cell references", () => {
    expect(parseRef("b12")).toEqual({ r: 12, c: 2 });
    expect(parseRef("$C$3")).toEqual({ r: 3, c: 3 });
    expect(parseRef("A0")).toBeNull();
    expect(parseRef("hello")).toBeNull();
  });
});

describe("number formats", () => {
  const fmt = (f: string, v: number) => SSF.format(fixFormat(f), v);
  it("handles Turkish dates and currency", () => {
    expect(fmt("dd.mm.yyyy", 45000)).toBe("15.03.2023");
    expect(fmt("#,##0.00 ₺", 1234.5)).toBe("1,234.50 ₺");
    expect(fmt('#,##0.00 "₺"', 1234.5)).toBe("1,234.50 ₺");
  });
  it("leaves decimal formats alone", () => {
    expect(fmt("#,##0.00", 1234.5)).toBe("1,234.50");
    expect(fmt("0.0%", 0.256)).toBe("25.6%");
  });
});

describe("typing numbers", () => {
  it("understands both decimal styles", () => {
    expect(parseNumber("1.234,56")).toBe(1234.56);
    expect(parseNumber("1,234.56")).toBe(1234.56);
    expect(parseNumber("3,5")).toBe(3.5);
    expect(parseNumber("1.000.000")).toBe(1000000);
    expect(parseNumber("-42")).toBe(-42);
    expect(parseNumber("12a")).toBeNull();
    expect(parseNumber("")).toBeNull();
  });
});

describe("pasting formulas", () => {
  it("moves relative references and keeps absolute ones", () => {
    expect(shiftFormula("SUM(A1:B2)+$C$1+C$1+$C1", 2, 1)).toBe("SUM(B3:C4)+$C$1+D$1+$C3");
  });
  it("ignores text in quotes and function names", () => {
    expect(shiftFormula('IF(A1>0,"A1",LOG10(A1))', 1, 0)).toBe('IF(A2>0,"A1",LOG10(A2))');
  });
});

describe("theme colours", () => {
  it("applies tint like Excel", () => {
    expect(themeColor(4, 0)).toBe("#4472c4");
    expect(themeColor(0, -0.5)).toBe("#808080");
    expect(themeColor(1, 0.5)).toBe("#808080");
  });
});
