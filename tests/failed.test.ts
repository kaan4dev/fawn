import { describe, it, expect } from "vitest";
import { NOT_ERRORS } from "../src/tabs";

describe("failed commands worth asking about", () => {
  const ignored = (cmd: string) => NOT_ERRORS.test(cmd) || NOT_ERRORS.test(cmd.split("|").pop()!.trim());
  it("offers real failures", () => {
    for (const c of ["npm test", "python3 run_pipeline.py --dry-run", "cargo build", "make", "pytest -x", "node build.js", "git push", "./deploy.sh"]) expect(ignored(c), c).toBe(false);
  });
  it("skips answers, agents and programs you leave yourself", () => {
    for (const c of ["grep foo x.txt", "cat a | grep b", "rg TODO", "diff a b", "[ -f x ]", "claude", "claude --continue", "codex", "vim x", "less log", "ssh host", "python3", "psql", "sudo grep x /etc/hosts", "git diff --exit-code"]) expect(ignored(c), c).toBe(true);
  });
});
