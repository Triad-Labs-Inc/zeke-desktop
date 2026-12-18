import { describe, expect, it } from "vitest";
import { planSlidePaste } from "../src/studioSlidesClipboard.ts";
import { applyStudioSlidesCommand, studioSlidesDeckOnly } from "../src/studioSlidesCommands.ts";
import { selectionUnits, withWholeGroups } from "../src/studioSlidesGroups.ts";
import { rotateBoxAbout } from "../src/studioSlidesGeometry.ts";
import { validateStudioSlidesDeck } from "../src/studioSlides.ts";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "../src/studioSlidesTypes.ts";

const shape = (id: string, groupId?: string): StudioSlideElement => ({
  id,
  kind: "shape",
  shape: "rect",
  x: 100,
  y: 100,
  width: 100,
  height: 50,
  ...(groupId !== undefined ? { groupId } : {}),
});

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "s1", elements }],
});

const applied = (
  deck: StudioSlidesDeck,
  command: Parameters<typeof applyStudioSlidesCommand>[1],
) => {
  const result = applyStudioSlidesCommand(deck, command, studioSlidesDeckOnly);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck.slides[0]!.elements;
};

const groupsOf = (elements: ReadonlyArray<StudioSlideElement>) =>
  Object.fromEntries(elements.map((el) => [el.id, el.groupId ?? null]));

describe("grouping", () => {
  it("groups the selection, folding any group in it into one", () => {
    const deck = deckWith([shape("a", "g1"), shape("b", "g1"), shape("c"), shape("d")]);
    // Choosing one member of g1 brings the whole group.
    const grouped = applied(deck, {
      type: "group_elements",
      slideId: "s1",
      elementIds: ["a", "c"],
      groupId: "g2",
    });
    expect(groupsOf(grouped)).toEqual({ a: "g2", b: "g2", c: "g2", d: null });
    expect(withWholeGroups(grouped, ["c"])).toEqual(["a", "b", "c"]);
    expect(selectionUnits(grouped)).toEqual([["a", "b", "c"], ["d"]]);
  });

  it("refuses one object or a group id in use, and ungroups every group touched", () => {
    const deck = deckWith([shape("a", "g1"), shape("b", "g1"), shape("c")]);
    const refused = applyStudioSlidesCommand(
      deck,
      {
        type: "group_elements",
        slideId: "s1",
        elementIds: ["c"],
        groupId: "g3",
      },
      studioSlidesDeckOnly,
    );
    expect(refused).toEqual({ ok: false, message: "Select two or more objects to group them." });
    expect(
      applyStudioSlidesCommand(
        deck,
        {
          type: "group_elements",
          slideId: "s1",
          elementIds: ["c", "a"],
          groupId: "g1",
        },
        studioSlidesDeckOnly,
      ),
    ).toMatchObject({ ok: true });
    const ungrouped = applied(deck, { type: "ungroup_elements", slideId: "s1", elementIds: ["a"] });
    expect(groupsOf(ungrouped)).toEqual({ a: null, b: null, c: null });
    expect(ungrouped[0]).not.toHaveProperty("groupId");
  });

  it("keeps old decks without group ids exactly as they were", () => {
    const old = deckWith([shape("a"), shape("b")]);
    const checked = validateStudioSlidesDeck(old);
    expect(checked.ok && checked.value).toEqual(old);
    expect(
      applyStudioSlidesCommand(
        old,
        { type: "ungroup_elements", slideId: "s1", elementIds: ["a"] },
        studioSlidesDeckOnly,
      ),
    ).toEqual({ ok: true, deck: old });
  });

  it("refuses a group id that is not a safe id", () => {
    const checked = validateStudioSlidesDeck(deckWith([{ ...shape("a"), groupId: "../x" }]));
    expect(checked.ok).toBe(false);
  });
});

describe("pasting groups", () => {
  it("gives a pasted group a new id, and drops a group left with one object", () => {
    let next = 0;
    const newId = () => {
      next += 1;
      return `new-${next}`;
    };
    const plan = planSlidePaste([shape("a", "g1"), shape("b", "g1"), shape("c", "g2")], {
      slide: { id: "s1", elements: [] },
      assetIds: new Set(),
      chartIds: new Set(),
      newId,
    });
    const [a, b, c] = plan.elements;
    expect(a!.groupId).toBe(b!.groupId);
    expect(a!.groupId).not.toBe("g1");
    // g2 had one object on the clipboard: no group.
    expect(c).not.toHaveProperty("groupId");
  });
});

describe("turning a group", () => {
  it("turns each member about the group's centre", () => {
    const turned = rotateBoxAbout(
      { x: 300, y: 100, width: 100, height: 50, rotation: 0 },
      { x: 200, y: 125 },
      90,
    );
    // Its centre (350, 125) swings to (200, 275); its own rotation follows.
    expect(turned.x + turned.width / 2).toBeCloseTo(200, 9);
    expect(turned.y + turned.height / 2).toBeCloseTo(275, 9);
    expect(turned.rotation).toBe(90);
  });
});
