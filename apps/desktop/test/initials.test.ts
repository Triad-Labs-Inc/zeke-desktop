import { describe, expect, it } from "vitest";
import { initialOf, initials } from "../src/renderer/lib/initials.ts";

describe("initials", () => {
  it.each([
    ["Ada Lovelace", "AL"],
    ["Grace Brewster Murray Hopper", "GH"],
    ["  ada  ", "A"],
    ["élise durand", "ÉD"],
    ["😀 Smile", "😀S"],
    ["", "?"],
    ["   ", "?"],
  ])("%j is %j", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });
});

describe("initialOf", () => {
  it.each([
    ["Ada Lovelace", "A"],
    ["analytical engine", "A"],
    ["élise", "É"],
    ["😀 Smile", "😀"],
    ["", "?"],
  ])("%j is %j", (name, expected) => {
    expect(initialOf(name)).toBe(expected);
  });
});
