import { describe, it, expect, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
import { macEditKey } from "../src/tabs";

const k = (key: string, mods: Partial<{ metaKey: boolean; altKey: boolean; ctrlKey: boolean; shiftKey: boolean }> = {}) =>
  macEditKey({ key, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, ...mods });

describe("macOS editing keys in the terminal", () => {
  it("⌘⌫ deletes the whole line", () => expect(k("Backspace", { metaKey: true })).toBe("\x15"));
  it("⌥⌫ deletes the previous word", () => expect(k("Backspace", { altKey: true })).toBe("\x17"));
  it("⌘← and ⌘→ go to the line ends", () => {
    expect(k("ArrowLeft", { metaKey: true })).toBe("\x01");
    expect(k("ArrowRight", { metaKey: true })).toBe("\x05");
  });
  it("⌥← and ⌥→ move by word", () => {
    expect(k("ArrowLeft", { altKey: true })).toBe("\x1bb");
    expect(k("ArrowRight", { altKey: true })).toBe("\x1bf");
  });
  it("leaves every other key alone", () => {
    expect(k("Backspace")).toBeNull();
    expect(k("a", { metaKey: true })).toBeNull();
    expect(k("ArrowLeft", { metaKey: true, shiftKey: true })).toBeNull();
  });
});
