import { readFileSync } from "node:fs";
import { docPresenceColors, docPresenceFlagPercent } from "@zeke/shared/docPresence";
import { describe, expect, it } from "vitest";

/**
 * Holds the window's colour tokens to WCAG's contrast: 4.5:1 for text, 3:1
 * for the edge of a control. Read from the stylesheets themselves, so a
 * token changed there is a token checked here.
 */

const read = (file: string) =>
  readFileSync(new URL(`../src/renderer/${file}`, import.meta.url), "utf8");

type Rgb = readonly [number, number, number];

/** The `--name: #hex` values of a stylesheet's first block with that selector. */
const hexTokens = (css: string, selector: ":root" | ".dark"): ReadonlyMap<string, string> => {
  const start = css.indexOf(`\n${selector} {`);
  const block = css.slice(start, css.indexOf("\n}", start));
  return new Map(
    [...block.matchAll(/^\s*--([\w-]+):\s*(#[\da-f]{6}(?:[\da-f]{2})?);/gim)].map((match) => [
      match[1] ?? "",
      match[2] ?? "",
    ]),
  );
};

const theme = read("theme.css");
const styles = read("styles.css");
const light = new Map([...hexTokens(theme, ":root"), ...hexTokens(styles, ":root")]);
const dark = new Map([...light, ...hexTokens(theme, ".dark"), ...hexTokens(styles, ".dark")]);

const channels = (hex: string): Rgb => {
  const at = (index: number) => Number.parseInt(hex.slice(index, index + 2), 16);
  return [at(1), at(3), at(5)];
};

/** `hex` as it shows over `under`: its own alpha, if it has one, mixes the two. */
const over = (hex: string, under: Rgb): Rgb => {
  const alpha = hex.length === 9 ? Number.parseInt(hex.slice(7), 16) / 255 : 1;
  const [r, g, b] = channels(hex);
  const mix = (top: number, below: number) => top * alpha + below * (1 - alpha);
  return [mix(r, under[0]), mix(g, under[1]), mix(b, under[2])];
};

const linear = (channel: number): number => {
  const share = channel / 255;
  return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
};

const luminance = (color: Rgb): number =>
  0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);

const contrast = (one: Rgb, other: Rgb): number => {
  const [darker, lighter] = [luminance(one), luminance(other)].toSorted((a, b) => a - b);
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
};

describe.each([
  ["light", light],
  ["dark", dark],
] as const)("the %s theme's contrast", (name, tokens) => {
  const token = (tokenName: string): string => {
    const value = tokens.get(tokenName);
    if (value === undefined) {
      throw new Error(`--${tokenName} has no hex value in the ${name} theme`);
    }
    return value;
  };
  /** The contrast of `ink` on `surfaces`, the first at the bottom, each over the one before. */
  const ratio = (ink: string, ...surfaces: ReadonlyArray<string>) => {
    const ground = surfaces.reduce<Rgb>(
      (under, surface) => over(token(surface), under),
      channels(token("background")),
    );
    return contrast(over(token(ink), ground), ground);
  };

  it.each(["background", "sidebar", "popover", "muted", "accent", "sidebar-accent"])(
    "keeps muted text at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("muted-foreground", surface)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("keeps a message's details at 4.5:1 at rest, under the pointer and on the band", () => {
    expect(ratio("message-meta", "background")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("message-meta", "message-hover")).toBeGreaterThanOrEqual(4.5);
    // Dark's band rows swap in --muted-foreground (`styles.css`).
    const onBand = name === "dark" ? "muted-foreground" : "message-meta";
    expect(ratio(onBand, "thread-tint")).toBeGreaterThanOrEqual(4.5);
  });

  // A row's hover or selection tint under one takes it a little below, to
  // 2.5:1 at the least.
  it.each(["background", "sidebar", "popover"])(
    "keeps the edge of an off control at 3:1 on --%s",
    (surface) => {
      expect(ratio("control-border", surface)).toBeGreaterThanOrEqual(3);
    },
  );

  it.each(["background", "sidebar", "message-hover", "accent"])(
    "keeps small clay words at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("mention", surface)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("keeps a mention chip's words at 4.5:1 on its own tint", () => {
    expect(ratio("mention", "background", "mention-chip")).toBeGreaterThanOrEqual(4.5);
    expect(
      ratio("mention-chip-selected-foreground", "background", "mention-chip-selected"),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the text on solid clay readable", () => {
    // White on the light clay is the design's own choice, 4.17:1: each count
    // says itself in words too. It may not get any fainter.
    const least = name === "light" ? 4.16 : 4.5;
    expect(ratio("clay-foreground", "clay")).toBeGreaterThanOrEqual(least);
    expect(ratio("mention-solid-foreground", "mention-solid")).toBeGreaterThanOrEqual(least);
  });

  it("shows a hover on the page, the sidebar and a muted control", () => {
    for (const surface of ["background", "sidebar", "muted"]) {
      expect(ratio("accent", surface)).toBeGreaterThan(1.05);
    }
  });
});

it("lifts dark menus and dialogs off the page", () => {
  expect(dark.get("popover")).not.toBe(dark.get("background"));
});

it("keeps white names at 4.5:1 on every presence flag", () => {
  for (const { strong } of docPresenceColors) {
    const [r, g, b] = channels(strong);
    const share = docPresenceFlagPercent / 100;
    expect(contrast([255, 255, 255], [r * share, g * share, b * share])).toBeGreaterThanOrEqual(
      4.5,
    );
  }
});
