import { describe as group, expect, test } from "vitest";
import { describe, age, size } from "../src/procs";

group("running processes", () => {
  test("interpreters are named after the script they run", () => {
    expect(describe("node /p/node_modules/.bin/vite --port 5173")).toEqual({ name: "vite", rest: "--port 5173" });
    expect(describe("/Users/x/dh-test/venv/bin/python publish.py --all")).toEqual({ name: "publish.py", rest: "--all" });
    expect(describe("claude --continue")).toEqual({ name: "claude", rest: "--continue" });
    expect(describe("-zsh")).toEqual({ name: "zsh", rest: "" });
    expect(describe("python3 -m http.server")).toEqual({ name: "python3", rest: "-m http.server" });
  });
  test("ages and sizes read naturally", () => {
    expect(age(42)).toBe("42 s");
    expect(age(3 * 3600 + 5 * 60)).toBe("3 h 5 min");
    expect(age(3 * 86400)).toBe("3 days");
    expect(size(512)).toBe("512 MB");
    expect(size(2048)).toBe("2.0 GB");
  });
});
