import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type ColorTokens,
  darkAvatarTints,
  darkColors,
  lightAvatarTints,
  lightColors,
} from "../src/theme/tokens.ts";

/** Holds the app's colours to WCAG's contrast, and to Zeke Desktop's own values. */

const linear = (channel: number): number => {
  const share = channel / 255;
  return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
};

const luminance = (hex: string): number => {
  const at = (index: number) => linear(Number.parseInt(hex.slice(index, index + 2), 16));
  return 0.2126 * at(1) + 0.7152 * at(3) + 0.0722 * at(5);
};

const contrast = (one: string, other: string): number => {
  const [darker, lighter] = [luminance(one), luminance(other)].toSorted((a, b) => a - b);
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
};

type Pair = readonly [ink: keyof ColorTokens, ground: keyof ColorTokens];

const everySurface = [
  "surface",
  "surfacePaper",
  "surfaceMuted",
  "popover",
  "hover",
  "selected",
  "notice",
  "inset",
  "insetChosen",
] as const;

const words: ReadonlyArray<Pair> = [
  ...everySurface.flatMap((ground): ReadonlyArray<Pair> => [
    ["onSurface", ground],
    ["secondary", ground],
  ]),
  ...(["surface", "surfacePaper", "surfaceMuted", "notice", "actionSoft"] as const).map(
    (ground): Pair => ["link", ground],
  ),
  ["action", "actionSoft"],
  ["onSurface", "popoverSelected"],
  ["popoverSecondary", "popover"],
  ["popoverSecondary", "popoverSelected"],
  ["onSurface", "mentionChip"],
  ["onSurface", "mentionChipYou"],
  ["onSurface", "findMark"],
  ["onSurface", "actionSoft"],
  ["onAction", "action"],
  ["onBadge", "badge"],
  ["onSwipe", "removed"],
  ["onSwipe", "secondary"],
  ["added", "surface"],
  ["added", "surfacePaper"],
  ["added", "addedSurface"],
  ["problem", "surface"],
  ["problem", "surfacePaper"],
  ["problem", "removedSurface"],
  ["removed", "popover"],
  ["slides", "slidesSurface"],
  ["sheets", "sheetsSurface"],
  ["whiteboard", "whiteboardSurface"],
];

/** What is found by its colour alone: an edge, a dot, a switch's track. */
const marks: ReadonlyArray<Pair> = [
  ["controlBorder", "surface"],
  ["controlBorder", "surfacePaper"],
  ["controlBorder", "hover"],
  ["link", "surface"],
  ["link", "surfacePaper"],
  ["online", "surfacePaper"],
  ["badge", "popover"],
];

describe.each([
  ["light", lightColors, lightAvatarTints],
  ["dark", darkColors, darkAvatarTints],
] as const)("the %s theme", (_, colors, tints) => {
  it.each(words)("keeps %s at 4.5:1 on %s", (ink, ground) => {
    expect(contrast(colors[ink], colors[ground])).toBeGreaterThanOrEqual(4.5);
  });

  it.each(marks)("keeps %s at 3:1 on %s", (mark, ground) => {
    expect(contrast(colors[mark], colors[ground])).toBeGreaterThanOrEqual(3);
  });

  it("keeps a person's initial at 4.5:1 on every tint", () => {
    for (const tint of tints) {
      expect(contrast(colors.onSurface, tint)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("tells the person's own mention from anyone else's", () => {
    expect(contrast(colors.mentionChip, colors.mentionChipYou)).toBeGreaterThan(1.1);
  });
});

it("raises what sits on what in dark", () => {
  const layers = [darkColors.surfacePaper, darkColors.surface, darkColors.popover];
  expect(layers.map(luminance)).toEqual(layers.map(luminance).toSorted((a, b) => a - b));
  expect(contrast(darkColors.surface, darkColors.surfacePaper)).toBeGreaterThan(1.05);
  expect(contrast(darkColors.popover, darkColors.surface)).toBeGreaterThan(1.05);
  expect(contrast(darkColors.popoverSelected, darkColors.popover)).toBeGreaterThan(1.2);
});

describe("beside Zeke Desktop", () => {
  const sheets = ["theme.css", "styles.css"].map((file) =>
    readFileSync(new URL(`../../desktop/src/renderer/${file}`, import.meta.url), "utf8"),
  );
  /** The value `selector`'s block gives `--name` on the Mac. */
  const onTheMac = (selector: ":root" | ".dark", name: string): string | undefined =>
    sheets
      .map((css) => {
        const start = css.indexOf(`\n${selector} {`);
        const block = css.slice(start, css.indexOf("\n}", start));
        return new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(block)?.[1];
      })
      .find((value) => value !== undefined)
      ?.toUpperCase();

  it.each([
    [":root", lightColors, lightAvatarTints],
    [".dark", darkColors, darkAvatarTints],
  ] as const)("has the same colours under %s", (selector, colors, tints) => {
    const shared: Readonly<Record<string, string>> = {
      background: colors.surfacePaper,
      card: colors.surface,
      popover: colors.popover,
      muted: colors.surfaceMuted,
      foreground: colors.onSurface,
      "muted-foreground": colors.secondary,
      border: colors.border,
      input: colors.borderStrong,
      "control-border": colors.controlBorder,
      primary: colors.action,
      "primary-foreground": colors.onAction,
      "primary-soft": colors.actionSoft,
      link: colors.link,
      ring: colors.link,
      count: colors.badge,
      "count-foreground": colors.onBadge,
      "mention-chip": colors.mentionChip,
      "find-mark": colors.findMark,
      online: colors.online,
      destructive: colors.removed,
      "kind-slides": colors.slides,
      "kind-sheets": colors.sheets,
      "kind-whiteboard": colors.whiteboard,
      ...Object.fromEntries(tints.map((tint, index) => [`avatar-${String(index + 1)}`, tint])),
    };
    const mac = Object.keys(shared).map((name) => [name, onTheMac(selector, name)]);
    expect(Object.fromEntries(mac)).toEqual(shared);
  });
});

it("draws clay in the logo alone", () => {
  const root = new URL("../", import.meta.url);
  const files = ["app", "src", "editor-web/src"].flatMap((folder) =>
    readdirSync(new URL(folder, root), { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(tsx?|css)$/.test(file))
      .map((file) => `${folder}/${file}`),
  );
  const clay = /#(?:c2603f|9c4a2e|e08b6b|d9795a|c65a2e|e08a63)/i;
  expect(files.filter((file) => clay.test(readFileSync(new URL(file, root), "utf8")))).toEqual([
    "src/ui/ZekeMark.tsx",
  ]);
});
