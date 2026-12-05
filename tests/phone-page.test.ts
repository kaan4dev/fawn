import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";

/**
 * Runs the phone page's script in a stub browser. Catches load-time mistakes (a helper used
 * before it is defined, a typo) that would leave the phone with a blank page.
 */
function fakeElement(): any {
  const children: any[] = [];
  const el: any = new Proxy({ children, style: { setProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, {
    get(t: any, k) {
      if (k in t) return t[k];
      if (k === "firstChild") return children[0] ?? null;
      if (["appendChild", "append", "prepend", "replaceChildren"].includes(String(k))) return (...xs: any[]) => { children.push(...xs); return xs[0]; };
      if (k === "querySelector") return () => null;
      if (k === "querySelectorAll") return () => [];
      if (k === "getContext") return () => ({ drawImage() {} });
      if (["addEventListener", "setAttribute", "removeAttribute", "focus", "remove", "scrollIntoView"].includes(String(k))) return () => {};
      return t[k];
    },
    set(t: any, k, v) { t[k] = v; return true; },
  });
  return el;
}

describe("phone page", () => {
  it("loads without errors", async () => {
    const html = readFileSync(new URL("../src-tauri/src/remote/phone.html", import.meta.url), "utf8");
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
    const elements = new Map<string, any>();
    const store = new Map<string, string>();
    const errors: unknown[] = [];
    const ctx: any = {
      location: { hash: "#" + "a".repeat(64) },
      history: { replaceState() {} },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
      document: {
        getElementById: (id: string) => elements.get(id) ?? elements.set(id, fakeElement()).get(id),
        createElement: () => fakeElement(),
        createTextNode: () => fakeElement(),
        createDocumentFragment: () => fakeElement(),
        querySelectorAll: () => [],
        addEventListener() {},
        body: fakeElement(),
        documentElement: fakeElement(),
        hidden: false,
      },
      navigator: {},
      fetch: async () => ({ ok: false, status: 401, json: async () => ({ pin: true }) }),
      setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
      createImageBitmap: async () => ({}),
      innerHeight: 800, scrollY: 0, scrollTo() {}, addEventListener() {},
      console,
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    try { vm.runInContext(script, ctx); } catch (e) { errors.push(e); }
    await new Promise((r) => setTimeout(r, 20));
    expect(errors).toEqual([]);
    expect(store.get("fawn-token")).toBe("a".repeat(64));
  });
  it("declares no global that Safari already owns", () => {
    // `const top = …` is fine in Node but a SyntaxError in Safari (window.top), which leaves the phone blank.
    const html = readFileSync(new URL("../src-tauri/src/remote/phone.html", import.meta.url), "utf8");
    const own = ["top", "parent", "self", "name", "status", "length", "origin", "frames", "opener", "closed", "location", "history", "screen", "event", "window", "document"];
    const clash = [...html.matchAll(/^\s{2}(?:const|let|var|function|async function)\s+(\w+)/gm)].map((m) => m[1]).filter((n) => own.includes(n));
    expect(clash).toEqual([]);
  });
});
