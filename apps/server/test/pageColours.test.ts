import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { iconStyle } from "../src/pageIcon.ts";
import { pageStyles } from "../src/pageStyles.ts";
import { publicDocStyles } from "../src/publicDocStyles.ts";

/**
 * The pages copy the desktop window's colours, because the server does not
 * import from it. This holds the copies to the window's stylesheets, and
 * the pages' text to WCAG's 4.5:1.
 */

const windowStyles = ["theme.css", "styles.css"].map((file) =>
  readFileSync(new URL(`../../desktop/src/renderer/${file}`, import.meta.url), "utf8"),
);

const hexesOf = (block: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    [...block.matchAll(/--([\w-]+): (#[\da-f]{6});/g)].map(([, name = "", hex = ""]) => [
      name,
      hex,
    ]),
  );

/** The tokens of the first block of `css` that opens with `opening`. */
const tokensAfter = (css: string, opening: string) => {
  const start = css.indexOf(opening);
  expect(start).toBeGreaterThan(-1);
  return hexesOf(css.slice(start, css.indexOf("}", start)));
};

const windowTokens = (selector: ":root" | ".dark"): Readonly<Record<string, string>> =>
  Object.fromEntries(
    windowStyles.flatMap((css) => Object.entries(tokensAfter(css, `\n${selector} {`))),
  );

const luminance = (hex: string): number => {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const share = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (one = "", other = ""): number => {
  const [darker = 0, lighter = 0] = [luminance(one), luminance(other)].toSorted((a, b) => a - b);
  return (lighter + 0.05) / (darker + 0.05);
};

describe.each([
  ["light", ":root", "\n:root {", "\n:root {", "sidebar"],
  [
    "dark",
    ".dark",
    ':root[data-theme="dark"] {',
    "@media (prefers-color-scheme: dark) {\n  :root {",
    "background",
  ],
] as const)("the pages in %s", (_, selector, opening, docOpening, ground) => {
  const app = windowTokens(selector);
  const page = tokensAfter(pageStyles, opening);
  const doc = tokensAfter(publicDocStyles, docOpening);

  it("have the window's colours", () => {
    for (const tokens of [page, doc]) {
      for (const name of ["foreground", "muted-foreground", "border"]) {
        expect([name, tokens[name]]).toEqual([name, app[name]]);
      }
    }
    for (const name of [
      "primary",
      "primary-hover",
      "primary-pressed",
      "primary-foreground",
      "control-border",
      "link",
      "ring",
    ]) {
      expect([name, page[name]]).toEqual([name, app[name]]);
    }
    expect(page["page"]).toBe(app[ground]);
    expect(page["field-border"]).toBe(app["input"]);
    expect(page["field-hover"]).toBe(app["accent"]);
    expect(page["field-pressed"]).toBe(app["sidebar-accent"]);
    expect(doc["page"]).toBe(app["background"]);
    expect(doc["link"]).toBe(app["link"]);
    expect(doc["code"]).toBe(app["muted"]);
  });

  it("keep their text at 4.5:1", () => {
    for (const surface of [
      "page",
      "field",
      "field-hover",
      "field-pressed",
      "track",
      "track-chosen",
    ]) {
      expect(contrast(page["foreground"], page[surface])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(page["muted-foreground"], page[surface])).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(page["link"], page["page"])).toBeGreaterThanOrEqual(4.5);
    for (const fill of ["primary", "primary-hover", "primary-pressed"]) {
      expect(contrast(page["primary-foreground"], page[fill])).toBeGreaterThanOrEqual(4.5);
    }
    for (const ink of ["foreground", "muted-foreground", "link"]) {
      expect(contrast(doc[ink], doc["page"])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("draw the logo in its own colours, the favicon the same", () => {
    const tile = selector === ".dark" ? "#ffffff" : "#1f2024";
    const person = selector === ".dark" ? "#1f2024" : "#ffffff";
    expect(page["logo-tile"]).toBe(tile);
    expect(page["logo-person"]).toBe(person);
    expect(iconStyle).toContain(`.tile{fill:${tile}}.person{fill:${person}}`);
  });
});
