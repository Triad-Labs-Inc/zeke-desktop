import { describe, expect, it } from "vitest";
import {
  applyStudioSlidesCommand,
  arrangeStudioSlideElements,
  studioSlidesDeckOnly,
} from "../src/studioSlidesCommands.ts";
import {
  alignBoxes,
  distributeBoxes,
  type SlideBox,
  snapLinesFor,
  snapRect,
  moveSnapTargets,
  snapMove,
} from "../src/studioSlidesGeometry.ts";
import { renderStudioSlideSvg } from "../src/studioSlidesSvg.ts";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "../src/studioSlidesTypes.ts";

const slideRect = { x: 0, y: 0, width: studioSlideWidth, height: studioSlideHeight };
const box = (x: number, y: number, width = 100, height = 50): SlideBox => ({
  x,
  y,
  width,
  height,
  rotation: 0,
});

describe("snapping", () => {
  const lines = snapLinesFor([box(400, 300, 200, 100)], slideRect);

  it("snaps to the slide's edges and centre lines within the threshold", () => {
    // Left edge 3 units from the slide's left edge.
    expect(snapRect(box(3, 200), lines, 4)).toMatchObject({ dx: -3, dy: 0 });
    // Centre 2 units from the slide's vertical centre line (640).
    const centred = snapRect(box(592, 600), lines, 4);
    expect(centred.dx).toBe(-2);
    expect(centred.guides.x).toContain(640);
    // Bottom edge 1 unit above the slide's bottom.
    expect(snapRect(box(900, 669), lines, 4).dy).toBe(1);
  });

  it("snaps to another object's edges and centre, and leaves far ones alone", () => {
    // Top edge 2 units below the other object's top (300).
    const result = snapRect(box(900, 302), lines, 4);
    expect(result.dy).toBe(-2);
    expect(result.guides.y).toContain(300);
    // Left edge lines up with the other object's centre (500) after snapping.
    expect(snapRect(box(497, 50), lines, 4).dx).toBe(3);
    // Nothing within 4 units: no move, no guides.
    expect(snapRect(box(150, 150), lines, 4)).toEqual({ dx: 0, dy: 0, guides: { x: [], y: [] } });
  });
});

describe("equal gaps", () => {
  const slide = { x: 0, y: 0, width: 1280, height: 720 };
  // Two boxes side by side with an 80-unit gap between them.
  const pair = [box(100, 100), box(280, 100)];

  it("snaps across so the gap to a neighbour matches a gap nearby, and marks it", () => {
    // Moving box 77 units right of the second one: within 4 of the 80 gap.
    const result = snapMove(box(457, 110), moveSnapTargets(pair, slide), 4);
    expect(result.dx).toBe(3);
    expect(result.gaps).toEqual([{ axis: "x", from: 380, to: 460, at: 130, size: 80 }]);
  });

  it("snaps down the same way, and leaves far or unfacing boxes alone", () => {
    const column = [box(100, 100), box(100, 210)];
    // 58 units below the second box; the gap above it is 60.
    expect(snapMove(box(120, 318, 80, 40), moveSnapTargets(column, slide), 4)).toMatchObject({
      dy: 2,
    });
    expect(snapMove(box(470, 110), moveSnapTargets(pair, slide), 4).gaps).toEqual([]);
    expect(snapMove(box(457, 400), moveSnapTargets(pair, slide), 4).gaps).toEqual([]);
  });

  it("offers no gap that another object sits in", () => {
    // A 20-wide box at 400 stands inside the 80 gap that would end at 460.
    const crowded = [...pair, box(400, 100, 20, 100)];
    const result = snapMove(box(457, 110), moveSnapTargets(crowded, slide), 4);
    expect(result.gaps).toEqual([]);
    expect(result.dx).toBe(0);
  });

  it("only matches gaps between neighbours, not across an object between them", () => {
    // A, B and C in a row 50 apart; A to C across B is 200, which is no gap.
    const row = [box(0, 300), box(150, 300), box(300, 300)];
    const targets = moveSnapTargets(row, slide);
    expect(targets.gaps.x).toEqual([50]);
  });
});

describe("align and distribute", () => {
  const three = [box(100, 100), box(300, 200, 200, 80), box(700, 120, 60, 40)];

  it("aligns a selection six ways to its bounds", () => {
    const bounds = { x: 100, y: 100, width: 660, height: 180 };
    expect(alignBoxes(three, "left", bounds).map((b) => b.x)).toEqual([100, 100, 100]);
    expect(alignBoxes(three, "right", bounds).map((b) => b.x + b.width)).toEqual([760, 760, 760]);
    expect(alignBoxes(three, "centre", bounds).map((b) => b.x + b.width / 2)).toEqual([
      430, 430, 430,
    ]);
    expect(alignBoxes(three, "top", bounds).map((b) => b.y)).toEqual([100, 100, 100]);
    expect(alignBoxes(three, "middle", bounds).map((b) => b.y + b.height / 2)).toEqual([
      190, 190, 190,
    ]);
    expect(alignBoxes(three, "bottom", bounds).map((b) => b.y + b.height)).toEqual([280, 280, 280]);
  });

  it("aligns one object to the slide", () => {
    expect(alignBoxes([box(100, 100)], "centre", slideRect)[0]).toMatchObject({ x: 590 });
  });

  it("spaces three or more evenly across and down, keeping the outer two", () => {
    const across = distributeBoxes(three, "across");
    // Outer two stay; the middle one sits with equal gaps on each side.
    expect(across[0]!.x).toBe(100);
    expect(across[2]!.x).toBe(700);
    const gapBefore = across[1]!.x - (across[0]!.x + 100);
    const gapAfter = across[2]!.x - (across[1]!.x + 200);
    expect(gapBefore).toBeCloseTo(gapAfter, 9);
    const down = distributeBoxes(three, "down");
    expect(down[0]!.y).toBe(100);
    expect(down[1]!.y).toBe(200);
    expect(distributeBoxes(three.slice(0, 2), "across")).toEqual(three.slice(0, 2));
  });
});

const shape = (id: string, zIndex?: number): StudioSlideElement => ({
  id,
  kind: "shape",
  shape: "rect",
  x: 10,
  y: 10,
  width: 100,
  height: 100,
  ...(zIndex !== undefined ? { zIndex } : {}),
});

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "s1", elements }],
});

const ids = (elements: ReadonlyArray<StudioSlideElement>) => elements.map((el) => el.id);

describe("arranging layers", () => {
  const stack = [shape("a"), shape("b"), shape("c"), shape("d")];

  it("moves forward, backward, to the front and to the back", () => {
    expect(ids(arrangeStudioSlideElements(stack, new Set(["b"]), "forward"))).toEqual([
      "a",
      "c",
      "b",
      "d",
    ]);
    expect(ids(arrangeStudioSlideElements(stack, new Set(["c"]), "backward"))).toEqual([
      "a",
      "c",
      "b",
      "d",
    ]);
    expect(ids(arrangeStudioSlideElements(stack, new Set(["a", "c"]), "front"))).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
    expect(ids(arrangeStudioSlideElements(stack, new Set(["b", "d"]), "back"))).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
    // Already on top: nothing moves.
    expect(ids(arrangeStudioSlideElements(stack, new Set(["d"]), "forward"))).toEqual(ids(stack));
  });

  it("changes nothing when the drawing order stays the same, even with zIndex", () => {
    const deck = deckWith([shape("a"), shape("b", 5)]);
    expect(
      applyStudioSlidesCommand(
        deck,
        {
          type: "arrange_elements",
          slideId: "s1",
          elementIds: ["b"],
          to: "front",
        },
        studioSlidesDeckOnly,
      ),
    ).toEqual({ ok: true, deck });
  });

  it("writes the new order into the list and drops zIndex, so the SVG draws it", () => {
    // c is drawn on top by its zIndex, though it comes first in the list.
    const deck = deckWith([shape("c", 5), shape("a"), shape("b")]);
    const result = applyStudioSlidesCommand(
      deck,
      {
        type: "arrange_elements",
        slideId: "s1",
        elementIds: ["a"],
        to: "front",
      },
      studioSlidesDeckOnly,
    );
    if (!result.ok) {
      throw new Error(result.message);
    }
    const elements = result.deck.slides[0]!.elements;
    expect(ids(elements)).toEqual(["b", "c", "a"]);
    expect(elements.every((el) => el.zIndex === undefined)).toBe(true);
    const svg = renderStudioSlideSvg({
      slide: result.deck.slides[0]!,
      theme: result.deck.theme,
      charts: [],
      resolvedAssets: {},
      slideIndex: 0,
    });
    const drawn = [...svg.matchAll(/data-element-id="([^"]+)"/g)].map((m) => m[1]);
    expect(drawn).toEqual(["b", "c", "a"]);
  });
});
