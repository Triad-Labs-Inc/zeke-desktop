import { describe, expect, it } from "vitest";
import { initialOf } from "../src/renderer/lib/initials.ts";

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
