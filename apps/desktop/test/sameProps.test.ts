import { describe, expect, it } from "vitest";
import { areSameProps } from "../src/renderer/lib/sameProps.ts";

describe("areSameProps", () => {
  const item = { id: "a" };
  it("takes new lists of the same things for the same", () => {
    expect(areSameProps({ items: [item], last: true }, { items: [item], last: true })).toBe(true);
  });
  it.each([
    ["changed", { items: [item], last: true }, { items: [item], last: false }],
    ["in a list changed", { items: [item] }, { items: [{ id: "b" }] }],
    ["came", { items: [item] }, { items: [item], last: true }],
    ["went", { items: [item], last: true }, { items: [item] }],
    ["took another's place", { items: [item], a: undefined }, { items: [item], b: undefined }],
  ])("sees a prop that %s", (_, before, after) => {
    expect(areSameProps(before, after)).toBe(false);
  });
});
