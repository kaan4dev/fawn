import { describe, expect, test } from "vitest";
import { EditorState, EditorSelection, Text, type StateCommand } from "@codemirror/state";
import { toggleWrap, toggleLines, toggleCode, makeLink } from "../src/formatbar";
import { changedLines } from "../src/editorx";

/** Run a command on `doc` with [from, to) selected; returns the text and the new selection. */
function run(cmd: StateCommand, doc: string, from: number, to = from) {
  let state = EditorState.create({ doc, selection: EditorSelection.range(from, to) });
  cmd({ state, dispatch: (tr) => { state = tr.state; } });
  const r = state.selection.main;
  return { text: state.doc.toString(), sel: state.sliceDoc(r.from, r.to) };
}

describe("format bar", () => {
  test("bold wraps and unwraps, keeping spaces outside", () => {
    expect(run(toggleWrap("**"), "make this bold", 5, 9)).toEqual({ text: "make **this** bold", sel: "this" });
    expect(run(toggleWrap("**"), "make **this** bold", 7, 11)).toEqual({ text: "make this bold", sel: "this" });
    expect(run(toggleWrap("**"), "make **this** bold", 5, 13).text).toBe("make this bold");
    expect(run(toggleWrap("**"), "a word b", 1, 7).text).toBe("a **word** b");
    expect(run(toggleWrap("_"), "x", 1).text).toBe("x__");
  });
  test("headings, lists and quotes per line, toggled", () => {
    expect(run(toggleLines("ul"), "one\ntwo", 0, 7).text).toBe("- one\n- two");
    expect(run(toggleLines("ul"), "- one\n- two", 0, 11).text).toBe("one\ntwo");
    expect(run(toggleLines("ol"), "one\n\ntwo", 0, 8).text).toBe("1. one\n\n2. two");
    expect(run(toggleLines("h1"), "## Title", 3).text).toBe("# Title");
    expect(run(toggleLines("quote"), "- item", 2).text).toBe("> item");
  });
  test("code and links", () => {
    expect(run(toggleCode, "call foo now", 5, 8).text).toBe("call `foo` now");
    expect(run(toggleCode, "a\nb", 0, 3).text).toBe("```\na\nb\n```");
    expect(run(makeLink, "see docs", 4, 8)).toEqual({ text: "see [docs](url)", sel: "url" });
  });
});

describe("changed-line strip", () => {
  const doc = (s: string) => Text.of(s.split("\n"));
  test("added, changed and removed lines", () => {
    expect(changedLines(doc("a\nb\nc"), doc("a\nb\nc"))).toEqual([]);
    expect(changedLines(doc("a\nb\nc"), doc("a\nb\nnew\nc"))).toEqual([{ line: 3, kind: "add" }]);
    expect(changedLines(doc("a\nb\nc"), doc("a\nB\nc"))).toEqual([{ line: 2, kind: "mod" }]);
    expect(changedLines(doc("a\nb\nc"), doc("a\nc"))).toEqual([{ line: 2, kind: "del" }]);
  });
});
