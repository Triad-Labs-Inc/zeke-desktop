import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The dark theme's tokens for Spaces M1 (#455, boards F32a and F32b): the
 * shared surfaces, the kind tiles, here now, the slide's desk and your own
 * selection on a slide. spacesDarkThemeUi.test.tsx checks the screens use them.
 */

const sourceOf = (file: string) =>
  readFileSync(path.join(import.meta.dirname, "../src/renderer", file), "utf8");

/** The declarations of the first `selector { … }` block in `css`. */
const blockOf = (css: string, selector: string): Map<string, string> => {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`No ${selector} block`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("\n}", start));
  const withoutComments = body.replaceAll(/\/\*[\s\S]*?\*\//g, "");
  return new Map(
    [...withoutComments.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
  );
};

describe("The dark tokens (F32a, F32b)", () => {
  const theme = sourceOf("theme.css");
  const styles = sourceOf("styles.css");

  it("gives the shared surfaces, borders and text their dark values", () => {
    const dark = blockOf(theme, ".dark");
    expect(Object.fromEntries(dark)).toMatchObject({
      "--background": "#191816",
      "--sidebar": "#22211f",
      "--muted": "#2a2927",
      "--border": "#2e2c2a",
      "--muted-foreground": "#a39f9a",
      "--foreground": "#f2f1ef",
      "--primary": "#f2f1ef",
      "--primary-foreground": "#191816",
    });
  });

  it("gives the kind tiles, here now, the slide's desk and your selection their dark values", () => {
    const light = blockOf(styles, ":root");
    const dark = blockOf(styles, ".dark");
    expect(Object.fromEntries(dark)).toMatchObject({
      "--kind-slides": "#d9795a",
      "--kind-slides-tile": "#d9795a2e",
      "--kind-sheets": "#8fae8a",
      "--kind-sheets-tile": "#8fae8a2e",
      "--kind-doc": "#a39f9a",
      "--kind-doc-tile": "#2a2927",
      "--online": "#4cc47e",
      "--slide-stage": "#121110",
      "--slide-selection-ring": "#f2f1ef",
      "--slide-handle": "#f2f1ef",
    });
    expect(Object.fromEntries(light)).toMatchObject({
      "--slide-stage": "#f1f1ef",
      "--slide-selection": "#37352f",
      "--slide-selection-ring": "transparent",
      "--slide-handle": "#ffffff",
    });
    // Your selection's ink is the same in both themes: dark sets no other.
    expect(dark.has("--slide-selection")).toBe(false);
    const inline = blockOf(styles, "@theme inline");
    expect(Object.fromEntries(inline)).toMatchObject({
      "--color-slide-stage": "var(--slide-stage)",
      "--color-slide-selection": "var(--slide-selection)",
      "--color-slide-handle": "var(--slide-handle)",
      "--shadow-slide": "var(--slide-shadow)",
      "--shadow-slide-selection": "0 0 0 1px var(--slide-selection-ring)",
    });
  });
});
