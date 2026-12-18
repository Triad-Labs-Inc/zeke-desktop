import { docPresenceColorOf } from "@zeke/shared/docPresence";
import {
  docMaxCursorSlideObjects,
  docMaxCursorTextOffset,
  type DocRemoteCursor,
  type DocSlidesCursor,
} from "@zeke/shared/docSyncProtocol";
import type { StudioSlideTextElement } from "@zeke/shared/studioSlides";
import { newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deckCollaboratorsOf,
  deckPlaceOf,
  makeSlidesCursorSender,
  peopleBySlide,
  slideOfPerson,
  slidePresenceLabel,
  slidesCursorSendMs,
  slideTextCaretOf,
  slideTextOffsetOf,
  slideTextPositionOf,
} from "../src/renderer/lib/deckPresence.ts";
import { currentSlideAt, followCurrentSlide } from "../src/renderer/lib/slidesCurrent.ts";

/**
 * Who else is where in a deck (board B13), without React: the others'
 * slides as the room relays them, this window's place sent at most ten
 * times a second, where someone's caret falls in a text box, and the
 * current slide held by its id while others change the slides.
 */

afterEach(() => {
  vi.useRealTimers();
});

const onSlide = (slideId: string, extra: Partial<DocSlidesCursor> = {}): DocSlidesCursor => ({
  slideId,
  objectIds: [],
  text: null,
  ...extra,
});

const remote = (
  connectionId: string,
  userId: string,
  name: string,
  slides?: DocSlidesCursor,
): DocRemoteCursor => ({
  connectionId,
  userId,
  name,
  anchor: null,
  head: null,
  ...(slides === undefined ? {} : { slides }),
});

describe("the others in a deck", () => {
  it("keeps the cursors with a slide, each in its person's colour, the same array for the same map", () => {
    const cursors = new Map([
      ["c-priya", remote("c-priya", "u-priya", "Priya Raman", onSlide("slide-3"))],
      ["c-prose", remote("c-prose", "u-prose", "Prose")],
      ["c-jonah", remote("c-jonah", "u-jonah", "  ", onSlide("slide-3", { objectIds: ["el-a"] }))],
    ]);
    const collaborators = deckCollaboratorsOf(cursors);
    expect(collaborators.map((each) => [each.connectionId, each.name])).toEqual([
      ["c-priya", "Priya Raman"],
      ["c-jonah", "Someone"],
    ]);
    // One colour per person everywhere: the same as their cursor in Docs and Sheets.
    expect(collaborators[0]?.color).toEqual(docPresenceColorOf("u-priya"));
    expect(deckCollaboratorsOf(cursors)).toBe(collaborators);
  });

  it("lists who is on each slide once, and finds a person's slide", () => {
    const collaborators = deckCollaboratorsOf(
      new Map([
        ["a", remote("a", "u-priya", "Priya Raman", onSlide("slide-3"))],
        ["b", remote("b", "u-priya", "Priya Raman", onSlide("slide-5"))],
        ["c", remote("c", "u-jonah", "Jonah Okafor", onSlide("slide-3"))],
      ]),
    );
    const bySlide = peopleBySlide(collaborators);
    expect(bySlide.get("slide-3")?.map((person) => person.name)).toEqual([
      "Priya Raman",
      "Jonah Okafor",
    ]);
    expect(bySlide.get("slide-5")?.map((person) => person.name)).toEqual(["Priya Raman"]);
    expect(slidePresenceLabel(bySlide.get("slide-3") ?? [])).toBe(
      "Priya Raman and Jonah Okafor are on this slide",
    );
    expect(slidePresenceLabel(bySlide.get("slide-5") ?? [])).toBe("Priya Raman is on this slide");
    // Their earliest connection's slide.
    expect(slideOfPerson(collaborators, "u-priya")).toBe("slide-3");
    expect(slideOfPerson(collaborators, "u-alex")).toBeUndefined();
  });
});

describe("this window's place in a deck", () => {
  it("cuts a place to what a frame carries", () => {
    const many = Array.from({ length: docMaxCursorSlideObjects + 4 }, (_, i) => `el-${i}`);
    const place = deckPlaceOf({
      slideId: "slide-3",
      objectIds: many,
      text: { objectId: "el-0", anchor: -3, head: docMaxCursorTextOffset + 10 },
    });
    expect(place.objectIds).toEqual(many.slice(0, docMaxCursorSlideObjects));
    expect(place.text).toEqual({ objectId: "el-0", anchor: 0, head: docMaxCursorTextOffset });
    expect(deckPlaceOf({ slideId: "slide-3", objectIds: [], text: null })).toEqual(
      onSlide("slide-3"),
    );
  });

  it("sends the first and the last place of a burst, never the same place twice", () => {
    vi.useFakeTimers();
    const sent: Array<DocSlidesCursor | null> = [];
    const sender = makeSlidesCursorSender((slides) => sent.push(slides));
    sender.place(onSlide("slide-1"));
    sender.place(onSlide("slide-2"));
    sender.place(onSlide("slide-3", { text: { objectId: "el-a", anchor: 1, head: 1 } }));
    expect(sent).toEqual([onSlide("slide-1")]);
    vi.advanceTimersByTime(slidesCursorSendMs);
    expect(sent.at(-1)).toEqual(
      onSlide("slide-3", { text: { objectId: "el-a", anchor: 1, head: 1 } }),
    );
    expect(sent).toHaveLength(2);
    vi.advanceTimersByTime(slidesCursorSendMs);
    sender.place(onSlide("slide-3", { text: { objectId: "el-a", anchor: 1, head: 1 } }));
    vi.advanceTimersByTime(slidesCursorSendMs);
    expect(sent).toHaveLength(2);
    // Leaving goes at once on dispose, then nothing more.
    sender.place(null);
    sender.dispose();
    expect(sent.at(-1)).toBeNull();
    sender.place(onSlide("slide-1"));
    vi.advanceTimersByTime(slidesCursorSendMs);
    expect(sent.at(-1)).toBeNull();
  });
});

const box = (texts: ReadonlyArray<string>, extra: Partial<StudioSlideTextElement> = {}) =>
  ({
    ...newStudioSlideTextBox("el-box"),
    x: 100,
    y: 50,
    width: 600,
    height: 200,
    fontSize: 20,
    paragraphs: texts.map((text) => ({ runs: [{ text }] })),
    ...extra,
  }) as StudioSlideTextElement;

describe("a caret in a text box", () => {
  it("counts offsets across paragraphs with one line break each", () => {
    const paragraphs = box(["Revenue", "grew 18%"]).paragraphs;
    expect(slideTextOffsetOf(paragraphs, { paragraph: 1, offset: 4 })).toBe(12);
    expect(slideTextPositionOf(paragraphs, 12)).toEqual({ paragraph: 1, offset: 4 });
    expect(slideTextPositionOf(paragraphs, 7)).toEqual({ paragraph: 0, offset: 7 });
    expect(slideTextPositionOf(paragraphs, 8)).toEqual({ paragraph: 1, offset: 0 });
    // Past the end: the end.
    expect(slideTextPositionOf(paragraphs, 99)).toEqual({ paragraph: 1, offset: 8 });
  });

  it("places a caret on its line, further right as it moves along, and on the next paragraph's line", () => {
    const el = box(["Revenue grew", "Second line"]);
    const start = slideTextCaretOf(el, { anchor: 0, head: 0 });
    const later = slideTextCaretOf(el, { anchor: 7, head: 7 });
    const next = slideTextCaretOf(el, { anchor: 13, head: 13 });
    expect(start.range).toEqual([]);
    expect(start.caret?.x).toBeCloseTo(el.x + (el.padding ?? 8));
    expect(later.caret!.x).toBeGreaterThan(start.caret!.x);
    expect(next.caret!.y).toBeGreaterThan(start.caret!.y);
    expect(next.caret?.x).toBeCloseTo(start.caret!.x);
    // Inside the box.
    expect(start.caret!.y).toBeGreaterThanOrEqual(el.y);
    expect(start.caret!.height).toBeGreaterThan(0);
  });

  it("marks a selection across paragraphs with one rectangle per line, either way round", () => {
    const el = box(["Revenue grew", "Second line"]);
    const forward = slideTextCaretOf(el, { anchor: 8, head: 19 });
    const backward = slideTextCaretOf(el, { anchor: 19, head: 8 });
    expect(forward.range).toHaveLength(2);
    expect(backward.range).toEqual(forward.range);
    expect(forward.range[0]!.y).toBeLessThan(forward.range[1]!.y);
    // The caret is at the head.
    expect(forward.caret!.y).toBe(forward.range[1]!.y);
    expect(backward.caret!.y).toBe(forward.range[0]!.y);
  });
});

const slides = (...ids: ReadonlyArray<string>) => ids.map((id) => ({ id }));

describe("the current slide, by id", () => {
  it("stays on its slide when others add a slide before or after it", () => {
    const current = currentSlideAt(slides("a", "b", "c"), 1);
    expect(current).toEqual({ slideId: "b", index: 1 });
    expect(followCurrentSlide(slides("a", "b", "c", "d"), current)).toBe(current);
    expect(followCurrentSlide(slides("new", "a", "b", "c"), current)).toEqual({
      slideId: "b",
      index: 2,
    });
  });

  it("stays on its slide when others delete another slide or move slides", () => {
    const current = currentSlideAt(slides("a", "b", "c"), 1);
    expect(followCurrentSlide(slides("b", "c"), current)).toEqual({ slideId: "b", index: 0 });
    expect(followCurrentSlide(slides("c", "a", "b"), current)).toEqual({ slideId: "b", index: 2 });
  });

  it("moves to the nearest slide left when its own is deleted", () => {
    const middle = currentSlideAt(slides("a", "b", "c"), 1);
    expect(followCurrentSlide(slides("a", "c"), middle)).toEqual({ slideId: "c", index: 1 });
    const last = currentSlideAt(slides("a", "b", "c"), 2);
    expect(followCurrentSlide(slides("a", "b"), last)).toEqual({ slideId: "b", index: 1 });
    // With no slide left it keeps what it had, for when one comes back.
    expect(followCurrentSlide([], last)).toBe(last);
  });
});
