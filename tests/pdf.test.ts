import { describe, it, expect, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), message: vi.fn() }));
import { parsePages } from "../src/pdftools";

describe("page lists", () => {
  it("parses ranges, singles and open ends", () => {
    expect(parsePages("1-3, 5, 8-", 10)).toEqual([0, 1, 2, 4, 7, 8, 9]);
    expect(parsePages("-2", 5)).toEqual([0, 1]);
    expect(parsePages("3 3 2", 5)).toEqual([1, 2]);
  });
  it("rejects pages that do not exist or bad input", () => {
    expect(parsePages("0", 5)).toBeNull();
    expect(parsePages("6", 5)).toBeNull();
    expect(parsePages("4-2", 5)).toBeNull();
    expect(parsePages("a", 5)).toBeNull();
    expect(parsePages("", 5)).toBeNull();
  });
});
