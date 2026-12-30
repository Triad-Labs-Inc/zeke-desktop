import { whiteboardColors } from "@zeke/shared/whiteboard";
import { describe, expect, it } from "vitest";
import { boardThemes } from "../src/boardTheme.ts";
import { StrokeRecorder, strokeOutline, strokeStart } from "../src/penStroke.ts";
import { sketchyArrow, sketchyOutline, stickyTilt } from "../src/sketch.ts";
import { boxTextLayout, headingSize, oneLine, bodyFonts } from "../src/textLayout.ts";
import { wrapText } from "../src/textWrap.ts";
import { measure } from "./helpers.ts";

const luminance = (color: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(color.slice(at, at + 2), 16) / 255;
    return part <= 0.039_28 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

const contrast = (a: string, b: string) => {
  const [low, high] = [luminance(a), luminance(b)].toSorted((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
};

describe.each(["light", "dark"] as const)("the %s theme", (name) => {
  const theme = boardThemes[name];

  it.each(whiteboardColors)("keeps text readable in %s", (color) => {
    expect(contrast(theme.textOnFills[color], theme.fills[color])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.texts[color], theme.board)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps a card's text readable, a locked one's too", () => {
    for (const color of [theme.mutedText, theme.newText, theme.texts.ink]) {
      expect(contrast(color, theme.cardFill)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(theme.mutedText, theme.lockedFill)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps quiet text and the selection visible", () => {
    expect(contrast(theme.mutedText, theme.board)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.selection, theme.board)).toBeGreaterThanOrEqual(3);
    expect(contrast(theme.changed, theme.board)).toBeGreaterThanOrEqual(3);
  });
});

const numbers = (path: string) => path.match(/-?\d+\.\d+/g)!.map(Number);

describe("the Sketchy look", () => {
  const curve = { start: [0, 0], control: [50, 20], end: [100, 0] } as const;

  it("draws an item the same way each time, and two items differently", () => {
    for (const shape of ["rect", "ellipse", "diamond"] as const) {
      expect(sketchyOutline(shape, 100, 80, "a")).toEqual(sketchyOutline(shape, 100, 80, "a"));
      expect(sketchyOutline(shape, 100, 80, "a")).not.toEqual(sketchyOutline(shape, 100, 80, "b"));
    }
    expect(sketchyArrow(curve, "a")).toEqual(sketchyArrow(curve, "a"));
    expect(stickyTilt("a")).toBe(stickyTilt("a"));
  });

  it("is the same on every screen and in every version", () => {
    expect(sketchyOutline("rect", 100, 80, "sticky-1")[0].slice(0, 40)).toMatchInlineSnapshot(
      `"M-0.20 -1.00C32.98 1.94 67.92 2.53 99.29"`,
    );
  });

  it("stays within a few units of the item's box, however large", () => {
    for (const size of [50, 5_000]) {
      const drawn = numbers(sketchyOutline("rect", size, size, "a").join(" "));
      expect(Math.min(...drawn)).toBeGreaterThan(-4.1);
      expect(Math.max(...drawn)).toBeLessThan(size + 4.1);
    }
  });

  it("leans stickies to both sides, by little", () => {
    const tilts = Array.from({ length: 200 }, (_, index) => stickyTilt(`s${index}`));
    const left = tilts.filter((tilt) => tilt < 0).length;
    expect(left).toBeGreaterThan(70);
    expect(left).toBeLessThan(130);
    expect(Math.max(...tilts.map(Math.abs))).toBeLessThan(0.0221);
  });
});

const wrap = (text: string, letters: number) => wrapText(text, letters, (part) => part.length);

describe("laying out text", () => {
  it("breaks where a text field does", () => {
    expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrap("one\n\ntwo\r\nthree", 9)).toEqual(["one", "", "two", "three"]);
    expect(wrap("a well-known fact", 7)).toEqual(["a well-", "known", "fact"]);
    expect(wrap("at -5 to", 4)).toEqual(["at", "-5", "to"]);
    expect(wrap("unbreakable word", 6)).toEqual(["unbrea", "kable", "word"]);
    expect(wrap("日本語の文章。", 6)).toEqual(["日本語の文", "章。"]);
    expect(wrap("", 5)).toEqual([""]);
  });

  it("never cuts an emoji in two", () => {
    expect(wrap("👩‍👩‍👧👩‍👩‍👧", 8)).toEqual(["👩‍👩‍👧", "👩‍👩‍👧"]);
  });

  it("gives a sticky the largest text that fits, the same size in both looks", () => {
    const item = { id: "a", order: "V", type: "sticky", color: "yellow" } as const;
    const box = [0, 0, 148, 148] as const;
    for (const text of ["Hi", "word ".repeat(30), "word ".repeat(50)]) {
      const clean = boxTextLayout({ ...item, box, text }, box, "clean", measure);
      const sketchy = boxTextLayout({ ...item, box, text }, box, "sketchy", measure);
      expect(clean.size).toBe(sketchy.size);
      expect(sketchy.lines.length * sketchy.lineHeight).toBeLessThanOrEqual(121);
    }
    expect(boxTextLayout({ ...item, box, text: "Hi" }, box, "clean", measure).size).toBe(20);
  });

  it("shrinks text until no word breaks, alike in both looks", () => {
    const item = { id: "a", order: "V", type: "sticky", color: "yellow" } as const;
    const box = [0, 0, 140, 140] as const;
    const layoutOf = (text: string, look: "clean" | "sketchy", measured = measure) =>
      boxTextLayout({ ...item, box, text }, box, look, measured);
    // At 20 "permissions" is 110 wide in the Clean look's font and 121 in the other, and 112 is free.
    const text = "Too many permissions up front";
    for (const look of ["clean", "sketchy"] as const) {
      const { size, lines } = layoutOf(text, look);
      expect(size).toBe(18);
      expect(lines.join(" ")).toBe(text);
      expect(lines.some((line) => line.split(" ").includes("permissions"))).toBe(true);
    }
    // A shape's room is what its outline leaves.
    const shape = { ...item, type: "shape", shape: "ellipse", box, text } as const;
    expect(boxTextLayout(shape, box, "clean", measure).lines.join(" ")).toBe(text);
  });

  it("breaks only a word too long for the smallest size, and keeps to that size", () => {
    const item = { id: "a", order: "V", type: "sticky", color: "yellow" } as const;
    const box = [0, 0, 140, 140] as const;
    const layoutOf = (text: string) => boxTextLayout({ ...item, box, text }, box, "clean", measure);
    expect(layoutOf("a".repeat(20))).toMatchObject({ size: 10, lines: ["a".repeat(20)] });
    const long = layoutOf("a".repeat(30));
    expect(long.size).toBe(10);
    expect(long.lines.length).toBe(2);
    // One word that breaks shrinks the text no further than one that just fits.
    expect(layoutOf(`${"a".repeat(30)} and more`).size).toBe(10);
  });

  it("gives standing text room for both fonts", () => {
    const { width, height } = headingSize("ten things", 20, measure);
    expect(width).toBeGreaterThanOrEqual(10 * 20 * 0.55);
    expect(width).toBeLessThan(10 * 20 * 0.55 + 4);
    expect(height).toBe(25);
    expect(headingSize("one\ntwo", 20, measure).height).toBe(50);
  });

  it("cuts a long title with an ellipsis", () => {
    expect(oneLine("A long title here", 50, 10, bodyFonts.clean, measure)).toBe("A long ti…");
    expect(oneLine("Short", 50, 10, bodyFonts.clean, measure)).toBe("Short");
  });
});

const recorded = () => {
  const recorder = new StrokeRecorder([0, 0, 0.5], 5);
  for (let step = 1; step <= 60; step += 1) {
    recorder.add([step * 4, Math.sin(step / 6) * 30, 0.5], false);
  }
  return recorder.finish();
};

describe("a pen stroke", () => {
  it("starts and ends where the hand did", () => {
    const points = recorded();
    expect(points[0]!.slice(0, 2)).toEqual([0, 0]);
    expect(points.at(-1)!.slice(0, 2)).toEqual([240, Math.sin(10) * 30]);
  });

  it("has an outline as wide as the pen, for a dot too", () => {
    const xs = numbers(strokeOutline([[10, 10, 0.5]], 8)).filter((_, index) => index % 2 === 0);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(3);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(12);
    expect(strokeOutline(recorded(), 5)).toMatch(/^M.*Z$/);
  });

  it("can be shown up to a part of its length", () => {
    const line = [
      [0, 0, 0.5],
      [10, 0, 0.5],
      [30, 0, 0.5],
    ] as const;
    expect(strokeStart(line, 0.5).at(-1)).toEqual([15, 0, 0.5]);
    expect(strokeStart(line, 1)).toBe(line);
  });
});
