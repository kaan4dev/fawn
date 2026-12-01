import { describe, it, expect, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
import { agentCommand, macEditKey } from "../src/tabs";
import { findPaths } from "../src/pathlib";

vi.stubGlobal("localStorage", { getItem: () => "off" });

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

describe("paths in terminal output", () => {
  const line = "  /Users/me/Library/Mobile Documents/com~apple~CloudDocs/t4/credentials.md";
  it("offers cuts at spaces for absolute paths, longest first", () => {
    const [f] = findPaths(line, "/cwd", "/Users/me");
    expect(f.start).toBe(2);
    expect(f.candidates[0].path).toBe("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/t4/credentials.md");
    expect(f.candidates.map((c) => c.path)).toContain("/Users/me/Library/Mobile");
  });
  it("drops :line and trailing punctuation", () => {
    const [f] = findPaths("see /tmp/a.py:42.", "/cwd", "/h");
    expect(f.candidates[0].path).toBe("/tmp/a.py");
  });
  it("resolves ~ and relative paths", () => {
    expect(findPaths("open ~/notes.md", "/cwd", "/h")[0].candidates[0].path).toBe("/h/notes.md");
    expect(findPaths("error in src/app.ts:12", "/proj", "/h")[0].candidates[0].path).toBe("/proj/src/app.ts");
  });
  it("finds relative paths at the end of a sentence", () => {
    const [f] = findPaths("Notu yazdım: reports/ingilizce/sorun-2026-12-01.txt. Metin aynı.", "/proj", "/h");
    expect(f.candidates[0].path).toBe("/proj/reports/ingilizce/sorun-2026-12-01.txt");
  });
  it("finds relative paths with & and Turkish letters", () => {
    expect(findPaths("Teşhis kontrolü: t&b-ortak/archive/TESHIS_TB_DEGERLER_0212.txt dosyasındaki", "/p", "/h")[0].candidates[0].path)
      .toBe("/p/t&b-ortak/archive/TESHIS_TB_DEGERLER_0212.txt");
    expect(findPaths("bak: raporlar/çalışma-özeti.md", "/p", "/h")[0].candidates[0].path).toBe("/p/raporlar/çalışma-özeti.md");
    expect(findPaths("ölçüm.py dosyası", "/p", "/h")[0].candidates[0].path).toBe("/p/ölçüm.py");
  });
  it("falls back to the project root for relative paths", () => {
    const [f] = findPaths("see src/app.ts", "/proj/sub", "/h", "/proj");
    expect(f.candidates.map((c) => c.path)).toEqual(["/proj/sub/src/app.ts", "/proj/src/app.ts"]);
  });
  it("ignores URLs", () => {
    expect(findPaths("https://example.com/a.js", "/cwd", "/h").filter((f) => f.candidates[0].path.includes("example"))).toEqual([]);
  });
});

describe("resuming agent sessions", () => {
  it("accepts only shell-safe session IDs", () => {
    expect(agentCommand("claude", { session: "abc-123_X" })).toBe("claude --resume abc-123_X");
    expect(agentCommand("codex", { session: "abc-123_X" })).toBe("codex resume abc-123_X");
    expect(agentCommand("claude", { session: "abc; touch /tmp/pwned" })).toBe("claude");
  });
});
