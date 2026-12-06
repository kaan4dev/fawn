import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { symbols } from "../src/editorplus";

const st = (doc: string, ext: any) => EditorState.create({ doc, extensions: [ext] });

describe("symbols", () => {
  it("python functions, classes and methods with depth", () => {
    const s = symbols(st("import os\n\nclass Loader:\n    def run(self):\n        pass\n\ndef main():\n    pass\n", python()));
    expect(s.map((x) => [x.name, x.kind, x.line, x.depth])).toEqual([["Loader", "class", 3, 0], ["run", "function", 4, 1], ["main", "function", 7, 0]]);
  });
  it("typescript", () => {
    const s = symbols(st("export function a() {}\nclass B { m() {} }\ninterface C { x: 1 }\n", javascript({ typescript: true })));
    expect(s.map((x) => x.name)).toEqual(["a", "B", "m", "C"]);
  });
  it("markdown headings", () => {
    const s = symbols(st("# Title\n\ntext\n\n## Part one\n", markdown()));
    expect(s.map((x) => [x.name, x.depth])).toEqual([["Title", 0], ["Part one", 1]]);
  });
  it("sql tables, views and CTEs", () => {
    const s = symbols(st("create or replace view hr.active as\nwith base as (select 1), latest as (select 2)\nselect * from latest;\nCREATE TABLE IF NOT EXISTS \"rw_rows\" (id int);", []), true);
    expect(s.map((x) => [x.name, x.kind])).toEqual([["hr.active", "view"], ["base", "cte"], ["latest", "cte"], ["rw_rows", "table"]]);
  });
});
