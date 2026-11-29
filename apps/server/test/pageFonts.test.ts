import { assert, describe, it } from "@effect/vitest";
import { existsSync } from "node:fs";
import {
  hashedPageFontName,
  pageFontKeys,
  readPageFontSource,
} from "../scripts/pageFontSources.ts";
import { pageFontData } from "../src/pageFonts/fontData.ts";

/**
 * The committed font data must be exactly the installed packages' files.
 * When this fails after a font package changed, run
 * `pnpm --filter @zeke/server embed-fonts` and commit the result.
 */
describe("the pages' embedded fonts", () => {
  it("equal the installed @fontsource-variable files, under names that match their hash", () => {
    assert.deepStrictEqual(Object.keys(pageFontData).toSorted(), pageFontKeys.toSorted());
    for (const key of pageFontKeys) {
      const bytes = readPageFontSource(key);
      assert.strictEqual(pageFontData[key].base64, bytes.toString("base64"), key);
      assert.strictEqual(pageFontData[key].fileName, hashedPageFontName(key, bytes), key);
    }
  });

  it("have their licences beside them", () => {
    for (const name of ["OFL-Geist.txt", "OFL-GeistMono.txt", "OFL-Manrope.txt"]) {
      assert.isTrue(existsSync(new URL(`../src/pageFonts/${name}`, import.meta.url)), name);
    }
  });
});
