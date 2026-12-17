import { describe, expect, it } from "vitest";
import { lineKind } from "../src/txtlook";

describe("lineKind", () => {
  it("finds the structure people type", () => {
    expect(lineKind("RUN — DEI check", "", "=================")).toBe("h");
    expect(lineKind("=================", "RUN — DEI check", "")).toBe("underline");
    expect(lineKind("-----", "", "")).toBe("rule");
    expect(lineKind("  - first item", "", "")).toBe("li");
    expect(lineKind("1) Commands: run these", "", "")).toBe("li");
    expect(lineKind("> quoted", "", "")).toBe("quote");
    expect(lineKind("name      size   date", "", "")).toBe("pre");
    expect(lineKind("ÖNEMLİ NOTLAR", "", "")).toBe("h");
    expect(lineKind("Steps:", "", "1. open")).toBe("lead");
    expect(lineKind("Just a sentence. Nothing special here.", "", "")).toBe("");
  });
});
