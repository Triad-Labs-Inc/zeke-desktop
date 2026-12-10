import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { darkAvatarTints, lightAvatarTints } from "../src/theme/tokens.ts";
import { avatarTintOf } from "../src/ui/avatarTint.ts";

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

describe("avatarTintOf", () => {
  it("uses Zeke Desktop's six tints, light and dark", () => {
    expect(desktopTints()).toEqual([lightAvatarTints, darkAvatarTints]);
  });

  it("gives an id the tint Zeke Desktop gives it", () => {
    // Desktop draws "a" with bg-avatar-5 (`apps/desktop/test/avatarTint.test.ts`).
    expect(avatarTintOf("a", lightAvatarTints)).toBe(lightAvatarTints[4]);
    expect(avatarTintOf("a", darkAvatarTints)).toBe(darkAvatarTints[4]);
  });

  it("gives no tint to someone without an id", () => {
    expect(avatarTintOf(null, lightAvatarTints)).toBeNull();
  });
});
