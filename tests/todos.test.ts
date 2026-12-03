import { describe, expect, test } from "vitest";
import { splitTitle, dueAt } from "../src/todos";

describe("to-do titles", () => {
  const projects = ["datahub-dev", "ford", "Home"];
  test("a known project prefix files the to-do under that project", () => {
    expect(splitTitle("datahub-dev: dashboard sırası", projects)).toEqual({ project: "datahub-dev", text: "dashboard sırası" });
    expect(splitTitle("Ford:   check the ETL", projects)).toEqual({ project: "ford", text: "check the ETL" });
  });
  test("anything else stays as written, without a project", () => {
    expect(splitTitle("buy milk", projects)).toEqual({ project: null, text: "buy milk" });
    expect(splitTitle("Note: unknown prefix", projects)).toEqual({ project: null, text: "Note: unknown prefix" });
    expect(splitTitle("ford:no space", projects)).toEqual({ project: null, text: "ford:no space" });
  });
});

describe("due presets", () => {
  const wed = new Date(2026, 11, 2, 16, 24); // Wednesday
  test("land on the expected local times", () => {
    expect(dueAt("", wed)).toBe(0);
    expect(dueAt("1h", wed)).toBe(wed.getTime() + 3600_000);
    expect(new Date(dueAt("eve", wed)).toString()).toBe(new Date(2026, 11, 2, 18, 0).toString());
    expect(new Date(dueAt("eve", new Date(2026, 11, 2, 19, 0))).toString()).toBe(new Date(2026, 11, 3, 18, 0).toString());
    expect(new Date(dueAt("tom", wed)).toString()).toBe(new Date(2026, 11, 3, 9, 0).toString());
    expect(new Date(dueAt("mon", wed)).toString()).toBe(new Date(2026, 11, 7, 9, 0).toString());
    expect(new Date(dueAt("mon", new Date(2026, 11, 7, 8, 0))).toString()).toBe(new Date(2026, 11, 14, 9, 0).toString());
  });
});
