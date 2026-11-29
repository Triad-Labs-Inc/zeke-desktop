import { describe, expect, it } from "vitest";
import { avatarTint } from "../src/renderer/lib/avatarTint.ts";

describe("avatarTint", () => {
  it("gives a person the same tint every time", () => {
    const id = "6f1c9a52-2d4e-4a8e-9f3b-0c1d2e3f4a5b";
    expect(avatarTint(id)).toBe(avatarTint(id));
  });

  it("is FNV-1a modulo six, so every computer agrees", () => {
    // FNV-1a of "a" is 0xe40c292c, which is 4 modulo 6: the fifth tint.
    expect(avatarTint("a")).toBe("bg-avatar-5");
  });

  it("spreads people over all six tints", () => {
    const tints = new Set(Array.from({ length: 200 }, (_, index) => avatarTint(`person-${index}`)));
    expect(tints.size).toBe(6);
  });

  it("gives someone with no id a tint no person gets", () => {
    const personTints = new Set(
      Array.from({ length: 200 }, (_, index) => avatarTint(`person-${index}`)),
    );
    expect(personTints.has(avatarTint(null))).toBe(false);
  });
});
