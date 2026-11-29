import { describe, it, expect, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { toObjects, fromJson } from "../src/convert";

describe("table conversions", () => {
  it("turns rows with a header into objects and skips empty rows", () => {
    expect(toObjects([["name", "city"], ["Ada", "İzmir"], ["", ""], ["Can", ""]]))
      .toEqual([{ name: "Ada", city: "İzmir" }, { name: "Can", city: "" }]);
  });
  it("names missing headers", () => {
    expect(toObjects([["a", ""], ["1", "2"]])).toEqual([{ a: "1", column2: "2" }]);
  });
  it("flattens JSON objects into a table with the union of keys", () => {
    expect(fromJson('[{"a":1,"b":{"x":true}},{"c":null,"a":"z"}]'))
      .toEqual([["a", "b", "c"], ["1", '{"x":true}', ""], ["z", "", ""]]);
  });
  it("accepts a single object", () => {
    expect(fromJson('{"k":"v"}')).toEqual([["k"], ["v"]]);
  });
});
