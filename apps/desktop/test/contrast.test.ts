import { readFileSync } from "node:fs";
import {
  docPresenceColors,
  docPresenceDarkTintPercent,
  docPresenceFlagPercent,
} from "@zeke/shared/docPresence";
import { describe, expect, it } from "vitest";

/**
 * Holds the window's colour tokens to WCAG's contrast: 4.5:1 for text, 3:1
 * for the edge of a control. Read from the stylesheets themselves, so a
 * token changed there is a token checked here.
 */

const read = (file: string) =>
  readFileSync(new URL(`../src/renderer/${file}`, import.meta.url), "utf8");

type Rgb = readonly [number, number, number];

type Selector = ":root" | ".dark";

/** A stylesheet's first block with that selector. */
const blockOf = (css: string, selector: Selector): string => {
  const start = css.indexOf(`\n${selector} {`);
  return css.slice(start, css.indexOf("\n}", start));
};

/** The name of every token the block sets. */
const tokenNames = (css: string, selector: Selector): ReadonlyArray<string> =>
  [...blockOf(css, selector).matchAll(/^\s*--([\w-]+):/gm)].map((match) => match[1] ?? "");

/** The `--name: #hex` values of the block. */
const hexTokens = (css: string, selector: Selector): ReadonlyMap<string, string> =>
  hexTokensIn(blockOf(css, selector));

const hexTokensIn = (block: string): ReadonlyMap<string, string> =>
  new Map(
    [...block.matchAll(/^\s*--([\w-]+):\s*(#[\da-f]{6}(?:[\da-f]{2})?);/gim)].map((match) => [
      match[1] ?? "",
      match[2] ?? "",
    ]),
  );

/** The body of the first rule that opens with `opening`. */
const ruleOf = (css: string, opening: string): string => {
  const start = css.indexOf(opening);
  return start === -1 ? "" : css.slice(start, css.indexOf("\n}", start));
};

const readPackage = (name: string) =>
  readFileSync(new URL(`../../../packages/${name}/src/styles.css`, import.meta.url), "utf8");

const docStyles = readPackage("doc-editor");
const boardStyles = readPackage("board-editor");
const theme = read("theme.css");
const styles = read("styles.css");
const light = new Map([...hexTokens(theme, ":root"), ...hexTokens(styles, ":root")]);
const darkOnly = new Map([...hexTokens(theme, ".dark"), ...hexTokens(styles, ".dark")]);
/** What `.dark` sets to anything else, such as another token: it must never be read as light's. */
const darkNotHex = [theme, styles].flatMap((css) =>
  tokenNames(css, ".dark").filter((name) => !darkOnly.has(name)),
);
const dark = new Map([...light, ...darkOnly]);
for (const name of darkNotHex) {
  dark.delete(name);
}
/** The rule for dark menus and dialogs, where a few tokens step up with the surface: `[selectors, body]`. */
const popoverRule = /\n\.dark\s+:is\(([^)]*)\) \{([^}]*)\}/.exec(styles);
const popoverSelectors = (popoverRule?.[1] ?? "").split(",").map((selector) => selector.trim());
const darkPopover = new Map([...dark, ...hexTokensIn(popoverRule?.[2] ?? "")]);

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

  it.each([
    "background",
    "card",
    "sidebar",
    "rail",
    "popover",
    "muted",
    "accent",
    "sidebar-accent",
    "quiet-button",
    "card-fill",
    "inset",
    "inset-chosen",
  ])("keeps muted text at 4.5:1 on --%s", (surface) => {
    expect(ratio("muted-foreground", surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps a message's details at 4.5:1 at rest, under the pointer and on the band", () => {
    expect(ratio("message-meta", "background")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("message-meta", "message-hover")).toBeGreaterThanOrEqual(4.5);
    // Dark's band rows swap in --muted-foreground (`styles.css`).
    const onBand = name === "dark" ? "muted-foreground" : "message-meta";
    expect(ratio(onBand, "thread-tint")).toBeGreaterThanOrEqual(4.5);
  });

  it.each([
    "background",
    "card",
    "sidebar",
    "popover",
    "muted",
    "message-hover",
    "accent",
    "sidebar-accent",
  ])("keeps the edge of an off control at 3:1 on --%s", (surface) => {
    expect(ratio("control-border", surface)).toBeGreaterThanOrEqual(3);
  });

  it.each(["background", "card", "sidebar", "accent", "sidebar-accent"])(
    "keeps the words of an agent at work at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("working", surface)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["background", "card", "sidebar", "accent", "sidebar-accent"])(
    "keeps the words of a question to the person, and of a failed thread, at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("needs-answer", surface)).toBeGreaterThanOrEqual(4.5);
      expect(ratio("pill-danger-foreground", surface)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["background", "card", "muted"])(
    "keeps a Studio thread named with @ at 4.5:1 on its chip on --%s",
    (surface) => {
      // `bg-link/10` (`mention-chip.tsx`).
      const chip = over(`${token("link")}1a`, over(token(surface), channels(token("background"))));
      expect(contrast(channels(token("link")), chip)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["background", "card", "sidebar", "message-hover", "accent", "sidebar-accent"])(
    "keeps small clay words at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("mention", surface)).toBeGreaterThanOrEqual(4.5);
    },
  );

  // Also the words of work under way in Studio, on the page and on its cards.
  it.each(["background", "card", "sidebar", "accent", "sidebar-accent"])(
    "keeps how many are here now at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("pill-connected-foreground", surface)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["background", "sidebar", "accent", "sidebar-accent"])(
    "keeps the external badge at 4.5:1 on --%s",
    (surface) => {
      expect(ratio("pill-external-foreground", surface, "pill-external")).toBeGreaterThanOrEqual(
        4.5,
      );
    },
  );

  // A row of Home's sidebar at rest, under the pointer and on screen.
  it.each(["sidebar", "accent", "sidebar-accent"])(
    "keeps a sidebar row's grey, bright and EXT at 4.5:1 on --%s, bright well apart from grey",
    (surface) => {
      const grey = ratio("muted-foreground", surface);
      expect(grey).toBeGreaterThanOrEqual(4.5);
      expect(ratio("sidebar-foreground", surface)).toBeGreaterThan(grey * 1.9);
      expect(
        ratio("pill-external-quiet-foreground", surface, "pill-external-quiet"),
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("keeps a face's initial and a column's letter at 4.5:1 on each person's tint", () => {
    const page = channels(token("background"));
    for (const { strong, tint } of docPresenceColors) {
      const share = docPresenceDarkTintPercent / 100;
      const [r, g, b] = channels(strong);
      const ground: Rgb =
        name === "light"
          ? channels(tint)
          : [
              r * share + page[0] * (1 - share),
              g * share + page[1] * (1 - share),
              b * share + page[2] * (1 - share),
            ];
      expect(contrast(channels(token("foreground")), ground)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the icon of a doc's tile at 4.5:1 on its fill, and the tile apart from a card", () => {
    expect(ratio("doc-tile-icon", "doc-tile")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("doc-tile", "card")).toBeGreaterThan(1.05);
    expect(ratio("doc-tile-edge", "doc-tile")).toBeGreaterThan(1.05);
  });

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

  it("shows a quiet button's hover clearly", () => {
    expect(ratio("quiet-button-hover", "quiet-button")).toBeGreaterThan(1.14);
    expect(ratio("muted-foreground", "quiet-button-hover")).toBeGreaterThanOrEqual(4.5);
  });

  it("shows a hover on the page, a card, the sidebar and a muted control", () => {
    for (const surface of ["background", "card", "sidebar", "muted"]) {
      expect(ratio("accent", surface)).toBeGreaterThan(1.05);
    }
  });
});

/** A token's own colour, which must be a solid one. */
const hex = (tokens: ReadonlyMap<string, string>, name: string): Rgb => {
  const value = tokens.get(name);
  if (value === undefined) {
    throw new Error(`--${name} has no hex value`);
  }
  return channels(value);
};

describe("the dark theme's surfaces", () => {
  it.each([
    ["background", "card"],
    ["background", "sidebar"],
    ["rail", "sidebar"],
    ["card", "popover"],
    ["card", "quiet-button"],
    ["card", "card-fill"],
    ["inset", "card"],
    ["inset", "inset-chosen"],
  ] as const)("raises what sits on --%s: --%s is lighter", (under, raised) => {
    const [below, above] = [hex(dark, under), hex(dark, raised)];
    expect(luminance(above)).toBeGreaterThan(luminance(below));
    expect(contrast(above, below)).toBeGreaterThan(1.04);
  });

  it.each([
    ["border", "background"],
    ["border", "card"],
    ["pane-border", "background"],
    ["sidebar-border", "sidebar"],
    ["sidebar-border", "rail"],
    ["input", "card"],
    ["input", "quiet-button"],
    ["input", "inset"],
  ] as const)("draws --%s so it shows on --%s", (line, surface) => {
    expect(contrast(hex(dark, line), hex(dark, surface))).toBeGreaterThan(1.3);
  });

  it("keeps a menu's edge, muted fills, hover, text and controls apart from its surface", () => {
    const popover = hex(darkPopover, "popover");
    expect(contrast(hex(darkPopover, "border"), popover)).toBeGreaterThan(1.3);
    for (const name of ["muted", "secondary", "card-fill", "accent"]) {
      const fill = hex(darkPopover, name);
      expect(contrast(fill, popover)).toBeGreaterThan(1.05);
      expect(contrast(hex(darkPopover, "muted-foreground"), fill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex(darkPopover, "control-border"), fill)).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(hex(darkPopover, "accent"), hex(darkPopover, "muted"))).toBeGreaterThan(1.05);
  });

  it("shows a doc's kind tile on a menu", () => {
    const tile = hex(darkPopover, "kind-doc-tile");
    expect(contrast(tile, hex(darkPopover, "popover"))).toBeGreaterThan(1.05);
  });

  it("steps up the doc editor's menus and the whiteboard's tools, which have classes of their own", () => {
    expect(popoverSelectors).toEqual(
      expect.arrayContaining([
        ".bg-popover",
        ".zeke-doc-toolbar",
        ".zeke-doc-menu",
        ".zeke-doc-comment-button",
        ".zeke-board",
      ]),
    );
    // Each reads the app's token on the element the rule names, so the step reaches it.
    const docMenu = ruleOf(docStyles, ".zeke-doc-comment-button {");
    expect(docMenu).toContain("--doc-hover: var(--accent,");
    expect(docMenu).toContain("--doc-border: var(--border,");
    const board = ruleOf(boardStyles, '.zeke-board[data-theme="dark"] {');
    expect(board).toContain("--board-surface: var(--popover,");
    expect(board).toContain("--board-border: var(--border,");
    expect(board).toContain("--board-hover: var(--accent,");
    expect(board).toContain("--board-chosen: var(--pressed,");
  });

  it("shows a menu's hover, and what is chosen above it, with the text on both", () => {
    const [popover, hover, chosen] = [
      hex(darkPopover, "popover"),
      hex(darkPopover, "accent"),
      hex(darkPopover, "pressed"),
    ];
    expect(contrast(hover, popover)).toBeGreaterThan(1.14);
    expect(contrast(chosen, popover)).toBeGreaterThan(1.2);
    expect(luminance(chosen)).toBeGreaterThan(luminance(hover));
    expect(contrast(hex(darkPopover, "muted-foreground"), chosen)).toBeGreaterThanOrEqual(4.5);
  });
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
