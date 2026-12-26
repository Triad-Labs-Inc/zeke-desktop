import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cn, customShadows, customTextSizes } from "../src/renderer/lib/utils.ts";

/**
 * Holds the window to its type scale (`styles.css`): `text-xs` (12) is the
 * smallest size of text, and a size is a token, never a `text-[13px]`.
 */

const renderer = path.join(import.meta.dirname, "../src/renderer");
const sources = readdirSync(renderer, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => ({
    file: file.split(path.sep).join("/"),
    lines: readFileSync(path.join(renderer, file), "utf8").split("\n"),
  }));

/** How many lines of each file match, only for the files with any. */
const linesWith = (pattern: RegExp): Record<string, number> =>
  Object.fromEntries(
    sources
      .map(({ file, lines }) => [file, lines.filter((line) => pattern.test(line)).length] as const)
      .filter(([, count]) => count > 0),
  );

/**
 * The only sizes in pixels, by the number of lines that hold one. Each is
 * drawn to fit a shape rather than set to be read, so the scale says
 * nothing about it. Take lines away freely; before adding one, use a token.
 */
const pixelSizesAllowed: Readonly<Record<string, number>> = {
  // Initials, sized to the circle around them.
  "components/ui/avatar.tsx": 8,
  "components/space-tile.tsx": 2,
  "components/studio/studio-project-badge.tsx": 3,
  // Pictures of slides, whose text scales with the slide.
  "components/file-preview/pptx-viewer.tsx": 7,
  "components/studio/studio-slides-layouts.tsx": 1,
};

describe("the type scale", () => {
  it("has no new text size in pixels", () => {
    const over = Object.entries(linesWith(/text-\[[\d.]+(?:px|rem|pt)\]/)).filter(
      ([file, count]) => count > (pixelSizesAllowed[file] ?? 0),
    );
    expect(over, "use a text-* token (see --text-* in styles.css)").toEqual([]);
  });

  it("keeps 10px for the EXT of a sidebar's row", () => {
    expect(Object.keys(linesWith(/\btext-3xs\b/))).toEqual(["components/ui/badge.tsx"]);
  });

  it("keeps 11px for counts and the rail's names", () => {
    expect(Object.keys(linesWith(/\btext-2xs\b/)).toSorted()).toEqual([
      "components/anchored-comments-panel.tsx",
      "components/rail.tsx",
      "components/ui/badge.tsx",
    ]);
  });

  it("sets the display face at 20px and up only", () => {
    const small = sources.flatMap(({ file, lines }) =>
      lines
        .filter(
          (line) => /\bfont-display\b/.test(line) && !/\btext-(?:xl|[2-9]xl|display)\b/.test(line),
        )
        .map((line) => `${file}: ${line.trim()}`),
    );
    // A slide layout's own picture, drawn in the deck's title face.
    expect(small.filter((line) => !line.includes("studio-slides-layouts.tsx"))).toEqual([]);
  });

  it("never fades muted text below its own contrast", () => {
    expect(linesWith(/\btext-(?:muted-foreground|message-meta)\/\d/)).toEqual({});
  });
});

describe("cn", () => {
  const styles = readFileSync(path.join(renderer, "styles.css"), "utf8");
  const namesIn = (pattern: RegExp) =>
    [...new Set([...styles.matchAll(pattern)].map((match) => match[1] ?? ""))].toSorted();

  it("knows every text size and shadow styles.css adds", () => {
    expect(namesIn(/^\s*--text-([a-z\d-]+?)--line-height:/gm)).toEqual(
      [...customTextSizes].toSorted(),
    );
    expect(namesIn(/^\s*--shadow-([a-z-]+):/gm)).toEqual([...customShadows].toSorted());
  });

  it.each(customTextSizes)("keeps a colour beside text-%s, in either order", (size) => {
    expect(cn("text-muted-foreground", `text-${size}`)).toBe(`text-muted-foreground text-${size}`);
    expect(cn(`text-${size}`, "text-mention")).toBe(`text-${size} text-mention`);
  });

  it.each(customTextSizes)("lets text-%s and Tailwind's sizes replace each other", (size) => {
    expect(cn("text-sm", `text-${size}`)).toBe(`text-${size}`);
    expect(cn(`text-${size}`, "text-sm")).toBe("text-sm");
  });
});
