/**
 * Where the pages' fonts come from, shared by `embed-page-fonts.ts`, which
 * writes them into `src/pageFonts/fontData.ts`, and by
 * `test/pageFonts.test.ts`, which checks that the committed data still
 * equals these files.
 *
 * Each font is the Latin, variable-weight file of its `@fontsource-variable`
 * package. All three are under the SIL Open Font License 1.1; the licence
 * texts sit beside the data.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** The fonts, by the key `fontData.ts` uses. */
export const pageFontKeys = ["geist", "geistMono", "manrope"] as const;

export type PageFontKey = (typeof pageFontKeys)[number];

/** Each font's own name and the package it comes from. */
export const pageFontSources: Record<PageFontKey, { name: string; packageName: string }> = {
  geist: { name: "geist", packageName: "@fontsource-variable/geist" },
  geistMono: { name: "geist-mono", packageName: "@fontsource-variable/geist-mono" },
  manrope: { name: "manrope", packageName: "@fontsource-variable/manrope" },
};

// Resolved from this package, where the fonts are devDependencies.
const require = createRequire(import.meta.url);

/** The font file's bytes, read from its installed package. */
export const readPageFontSource = (key: PageFontKey): Buffer => {
  const { name, packageName } = pageFontSources[key];
  return readFileSync(require.resolve(`${packageName}/files/${name}-latin-wght-normal.woff2`));
};

/**
 * The name the font is served under: its own name and the first eight hex
 * digits of its SHA-256. A new file gets a new name, which is what makes the
 * year-long browser cache on the font routes safe.
 */
export const hashedPageFontName = (key: PageFontKey, bytes: Uint8Array) =>
  `${pageFontSources[key].name}-${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}.woff2`;
