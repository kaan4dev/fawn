import { describe, expect, it, vi } from "vitest";
import { ago } from "../src/sessionlib";

describe("conversation age labels", () => {
  it("uses minute and hour labels for recent sessions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    expect(ago(Date.now() - 2 * 60_000)).toBe("2 min ago");
    expect(ago(Date.now() - 3 * 60 * 60_000)).toBe("3 h ago");
    vi.useRealTimers();
  });
});
