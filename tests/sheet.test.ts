import { describe, it, expect } from "vitest";
import { parseCsv, toCsv, colName } from "../src/sheet";

describe("csv", () => {
  it("parses quotes, separators and newlines inside fields", () => {
    expect(parseCsv('a,"b,c","say ""hi"""\r\n1,"two\nlines",3\n')).toEqual([["a", "b,c", 'say "hi"'], ["1", "two\nlines", "3"]]);
  });
  it("round-trips", () => {
    const rows = [["name", "note"], ["Koç", 'has "quotes", commas']];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
  it("handles tabs and a BOM", () => {
    expect(parseCsv("﻿a\tb\n", "\t")).toEqual([["a", "b"]]);
  });
  it("does not grow the file with trailing empties", () => {
    expect(toCsv([["a", "", ""], ["", ""], []])).toBe("a\n");
  });
});

describe("colName", () => {
  it("names columns like a spreadsheet", () => {
    expect([0, 25, 26, 51, 52, 701, 702].map(colName)).toEqual(["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
  });
});
