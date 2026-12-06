import { describe as group, it, expect } from "vitest";
import { nextAt, firstAt, due, describe, GRACE, type Scheduled } from "../src/schedulelib";

const at = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min).getTime();

group("scheduled tasks", () => {
  it("one-off tasks do not come back", () => {
    expect(nextAt(at(2026, 12, 7), "once", at(2026, 12, 7, 9, 1))).toBeNull();
  });
  it("repeats keep the clock time", () => {
    // Monday 7 Dec 2026, 09:00.
    expect(nextAt(at(2026, 12, 7), "daily", at(2026, 12, 7, 9, 1))).toBe(at(2026, 12, 8));
    expect(nextAt(at(2026, 12, 7), "weekly", at(2026, 12, 7, 9, 1))).toBe(at(2026, 12, 14));
    // Across the end of daylight saving time (Europe, 25 Oct 2026) the hour stays 09:00.
    expect(new Date(nextAt(at(2026, 10, 24), "daily", at(2026, 10, 24, 10))!).getHours()).toBe(9);
  });
  it("weekdays skip the weekend", () => {
    // Friday 11 Dec → Monday 14 Dec.
    expect(nextAt(at(2026, 12, 11), "weekdays", at(2026, 12, 11, 9, 1))).toBe(at(2026, 12, 14));
    expect(firstAt(at(2026, 12, 12), "weekdays")).toBe(at(2026, 12, 14));
    expect(firstAt(at(2026, 12, 12), "once")).toBe(at(2026, 12, 12));
  });
  it("a Mac asleep for a week catches up to the next time, not every missed one", () => {
    expect(nextAt(at(2026, 12, 7), "daily", at(2026, 12, 14, 12))).toBe(at(2026, 12, 15));
  });
  it("sends late only within the grace period", () => {
    const s = { at: at(2026, 12, 7) } as Scheduled;
    expect(due(s, s.at - 1)).toBe("wait");
    expect(due(s, s.at)).toBe("send");
    expect(due(s, s.at + GRACE)).toBe("send");
    expect(due(s, s.at + GRACE + 1)).toBe("missed");
  });
  it("describes the time", () => {
    const now = at(2026, 12, 7, 8);
    expect(describe({ at: at(2026, 12, 7), repeat: "once" }, now)).toBe("Today 09:00");
    expect(describe({ at: at(2026, 12, 8), repeat: "weekdays" }, now)).toBe("Tomorrow 09:00, every weekday");
    expect(describe({ at: at(2026, 12, 14), repeat: "weekly" }, now)).toBe("Mon 14 Dec 09:00, every Monday");
  });
});
