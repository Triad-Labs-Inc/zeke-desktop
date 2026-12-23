import { docPresenceColorOf } from "@zeke/shared/docPresence";
import { docMaxCursorConnections } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import {
  maxPresenceFaces,
  mixOver,
  noCursors,
  othersInDoc,
  presenceFaceOf,
  presenceStackOf,
  prunedCursors,
  withCursor,
} from "../src/lib/docPresenceModel.ts";
import { darkColors, lightColors } from "../src/theme/tokens.ts";

const ada = { userId: "adaUser01", name: "Ada" };
const priya = { userId: "priyaUser02", name: "Priya" };
const jonah = { userId: "jonahUser03", name: "Jonah" };
const kes = { userId: "kesUser04", name: "Kes" };
const lin = { userId: "linUser05", name: "  " };

const cursor = (connectionId: string, anchor: string | null = "AQID") => ({
  connectionId,
  userId: priya.userId,
  name: priya.name,
  anchor,
  head: anchor,
});

describe("who the header shows", () => {
  it("is everyone but the person, in the room's order", () => {
    expect(othersInDoc([jonah, ada, priya], ada.userId)).toEqual([jonah, priya]);
    expect(othersInDoc([ada], ada.userId)).toEqual([]);
    expect(othersInDoc([], ada.userId)).toBe(othersInDoc([ada], ada.userId));
  });

  it("shows up to three faces, then two and a +N, counting everyone in the label", () => {
    const three = presenceStackOf([priya, jonah, kes], "light", lightColors.surface);
    expect(three.faces.map((face) => face.name)).toEqual(["Priya", "Jonah", "Kes"]);
    expect(three.more).toBe(0);

    const five = presenceStackOf([priya, jonah, kes, lin, ada], "light", lightColors.surface);
    expect(five.faces).toHaveLength(maxPresenceFaces - 1);
    expect(five.more).toBe(3);
    expect(five.label).toBe("Priya, Jonah and 3 others are here");

    expect(presenceStackOf([], "light", lightColors.surface)).toEqual({
      faces: [],
      more: 0,
      label: null,
    });
  });

  it("rings each face in the colour of the person's cursor, with their tint, or faint in the dark", () => {
    const color = docPresenceColorOf(priya.userId);
    expect(presenceFaceOf(priya, "light", lightColors.surface)).toEqual({
      userId: priya.userId,
      name: "Priya",
      initial: "P",
      ring: color.strong,
      fill: color.tint,
    });
    const dark = presenceFaceOf(priya, "dark", darkColors.surface);
    expect(dark.ring).toBe(color.strong);
    // 30% of the strong colour over the dark surface, solid.
    expect(dark.fill).toBe(mixOver(color.strong, darkColors.surface, 30));
    expect(dark.fill).toMatch(/^#[0-9A-F]{6}$/);
  });

  it("gives a nameless person the calm fallback, and an initial for any name", () => {
    expect(presenceFaceOf(lin, "light", lightColors.surface)).toMatchObject({
      name: "Someone",
      initial: "S",
    });
    expect(presenceFaceOf({ userId: "u", name: "élodie" }, "light", "#FFFFFF").initial).toBe("É");
  });

  it("mixes two colours channel by channel", () => {
    expect(mixOver("#FFFFFF", "#000000", 30)).toBe("#4D4D4D");
    expect(mixOver("#3F8F6B", "#191816", 100)).toBe("#3F8F6B");
    expect(mixOver("#3F8F6B", "#191816", 0)).toBe("#191816");
    expect(mixOver("red", "#191816", 30)).toBe("red");
  });
});

describe("the others' cursors", () => {
  it("keeps each connection's latest cursor, and answers the same map when nothing changed", () => {
    const one = withCursor(noCursors, cursor("a"));
    expect([...one.values()]).toEqual([cursor("a")]);
    expect(withCursor(one, cursor("a"))).toBe(one);
    const moved = withCursor(one, cursor("a", "BAUG"));
    expect(moved.get("a")?.anchor).toBe("BAUG");
    expect(one.get("a")?.anchor).toBe("AQID");
  });

  it("forgets a cursor that left the doc, and one the room no longer lists", () => {
    const two = withCursor(withCursor(noCursors, cursor("a")), cursor("b"));
    expect([...withCursor(two, cursor("a", null)).keys()]).toEqual(["b"]);
    expect(withCursor(two, cursor("c", null))).toBe(two);
    expect([...prunedCursors(two, ["b", "z"]).keys()]).toEqual(["b"]);
    expect(prunedCursors(two, ["a", "b"])).toBe(two);
  });

  it("keeps no more cursors than the room may list", () => {
    let cursors = noCursors;
    for (let index = 0; index < docMaxCursorConnections + 5; index += 1) {
      cursors = withCursor(cursors, cursor(`c${String(index)}`));
    }
    expect(cursors.size).toBe(docMaxCursorConnections);
  });
});

describe("someone else on a whiteboard", () => {
  it("is followed as they move and drag, and is the same while they rest", () => {
    const at = (x: number, dx: number | null = null) => ({
      ...cursor("c1", null),
      board: {
        pointer: { x, y: 0 },
        itemIds: ["a"],
        drag: dx === null ? null : { dx, dy: 0 },
        stroke: null,
      },
    });
    const first = withCursor(noCursors, at(1));
    expect(first.get("c1")?.board?.pointer).toEqual({ x: 1, y: 0 });
    expect(withCursor(first, at(1))).toBe(first);
    expect(withCursor(first, at(2)).get("c1")?.board?.pointer).toEqual({ x: 2, y: 0 });
    expect(withCursor(first, at(1, 5)).get("c1")?.board?.drag).toEqual({ dx: 5, dy: 0 });
    expect(withCursor(first, cursor("c1", null)).size).toBe(0);
  });
});
