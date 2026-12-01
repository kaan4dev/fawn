/** Resolve path-looking spans printed in a terminal without running them as commands. */
export function findPaths(line: string, cwd: string, home: string, root?: string) {
  const out: { start: number; candidates: { path: string; len: number }[] }[] = [];
  const abs = (p: string) => (p.startsWith("~/") ? home + p.slice(1) : p.startsWith("/") ? p : `${cwd}/${p.replace(/^\.\//, "")}`);
  const taken = new Set<number>();
  // Absolute paths may contain spaces: try every cut at a space, longest first is decided later.
  for (const m of line.matchAll(/(^|[\s'"`(\[<=])((?:~\/|\/)(?!\/)[^'"`<>|]*)/g)) {
    const start = m.index! + m[1].length;
    let body = m[2].replace(/\s+$/, "");
    body = body.replace(/[.,;)\]]+$/, "").replace(/:\d+(?::\d+)?$/, "").replace(/[.,;:)\]]+$/, "");
    if (body.length < 2) continue;
    const cuts = [body.length];
    for (let i = body.length - 1; i > 0 && cuts.length < 8; i--) if (body[i] === " ") cuts.push(i);
    const candidates = cuts.map((len) => body.slice(0, len).replace(/[.,;:)\]]+$/, "")).filter((c) => c.length > 1)
      .map((c) => ({ path: abs(c), len: c.length }));
    if (candidates.length) { out.push({ start, candidates }); taken.add(start); }
  }
  // Relative paths like src/app.ts:42 (no spaces), also at the end of a sentence ("…/notes.txt.").
  // Tried against the terminal's folder first, then the project root (agents print root-relative paths).
  // Letters in any script (Turkish file names) and the punctuation real names use: & % = ~ # , +
  for (const m of line.matchAll(/(?<![\p{L}\p{N}_/~.&-])((?:\.{1,2}\/)?[\p{L}\p{N}_@+&-][\p{L}\p{N}_@.+&%=~#\/-]*\.[\p{L}\p{N}]{1,10})(?=$|[\s:'"`),;!?\]]|\.(?:$|[\s)'"`]))/gu)) {
    if (taken.has(m.index!) || /^https?:/.test(m[1]) || !m[1].includes("/") && !/\.\w+$/.test(m[1])) continue;
    const candidates = [{ path: abs(m[1]), len: m[1].length }];
    if (root && root !== cwd && !m[1].startsWith("..")) candidates.push({ path: `${root}/${m[1].replace(/^\.\//, "")}`, len: m[1].length });
    out.push({ start: m.index!, candidates });
  }
  return out.slice(0, 16);
}
