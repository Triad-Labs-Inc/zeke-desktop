import { describe, expect, it } from "vitest";
import { avatarTintCount, avatarTintIndex } from "../src/avatarTints.ts";

describe("avatarTintIndex", () => {
  it("is FNV-1a modulo six, so every computer and phone agrees", () => {
    // FNV-1a of "a" is 0xe40c292c, which is 4 modulo 6; of "" it is the offset basis.
    expect(avatarTintIndex("a")).toBe(4);
    expect(avatarTintIndex("")).toBe(0x811c9dc5 % 6);
    expect(avatarTintIndex("u-grace")).toBe(3);
  });

  it("spreads people over all six tints", () => {
    const tints = new Set(Array.from({ length: 200 }, (_, index) => avatarTintIndex(`p-${index}`)));
    expect(tints.size).toBe(avatarTintCount);
  });
});
