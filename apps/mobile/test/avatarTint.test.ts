import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { darkAvatarTints, lightAvatarTints } from "../src/theme/tokens.ts";
import { avatarTintIndex, avatarTintOf } from "../src/ui/avatarTint.ts";

/** Zeke Desktop's `--avatar-N` values, in order, from its stylesheet's light and dark blocks. */
const desktopTints = (): ReadonlyArray<ReadonlyArray<string>> => {
  const css = readFileSync(
    new URL("../../desktop/src/renderer/styles.css", import.meta.url),
    "utf8",
  );
  const values = [...css.matchAll(/--avatar-[1-6]:\s*(#[0-9a-f]{6});/giu)].map(([, hex = ""]) =>
    hex.toUpperCase(),
  );
  return [values.slice(0, 6), values.slice(6, 12)];
};

describe("avatarTint", () => {
  it("uses Zeke Desktop's six tints, light and dark", () => {
    expect(desktopTints()).toEqual([lightAvatarTints, darkAvatarTints]);
  });

  it("picks the same tint as Zeke Desktop for the same id", () => {
    // The values Desktop's FNV-1a gives (`apps/desktop/test/avatarTint.test.ts`: "a" is bg-avatar-5).
    expect(avatarTintIndex("a", 6)).toBe(4);
    expect(avatarTintIndex("u-grace", 6)).toBe(3);
    expect(avatarTintIndex("person-1", 6)).toBe(0);
    expect(avatarTintIndex("", 6)).toBe(0x811c9dc5 % 6);
    expect(avatarTintOf("a", lightAvatarTints)).toBe("#D9CFE6");
    expect(avatarTintOf("a", darkAvatarTints)).toBe("#5F4F78");
  });

  it("is stable and spreads people over all six tints", () => {
    const tints = new Set(
      Array.from({ length: 200 }, (_, index) => avatarTintOf(`person-${index}`, lightAvatarTints)),
    );
    expect(tints).toEqual(new Set(lightAvatarTints));
    expect(avatarTintOf("u-1", lightAvatarTints)).toBe(avatarTintOf("u-1", lightAvatarTints));
  });

  it("gives no tint to someone without an id", () => {
    expect(avatarTintOf(null, lightAvatarTints)).toBeNull();
    expect(avatarTintOf("u-1", [])).toBeNull();
  });
});
