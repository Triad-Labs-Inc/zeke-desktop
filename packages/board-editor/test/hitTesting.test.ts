import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { describe, expect, it } from "vitest";
import { BoardModel } from "../src/boardModel.ts";
import { itemAt, itemsTouching } from "../src/hitTesting.ts";
import { arrow, boardWith, pen, sticky } from "./helpers.ts";

const box = [100, 100, 200, 100] as const;
const docId = "11111111-1111-4111-8111-111111111111";

const hits = (item: NewWhiteboardItem, x: number, y: number, zoom = 1) =>
  itemAt(new BoardModel(boardWith([item])), [x, y], zoom)?.id === item.id;

describe("what is under the pointer", () => {
  it.each<readonly [string, NewWhiteboardItem]>([
    ["a sticky", { id: "a", type: "sticky", box, color: "yellow", text: "" }],
    ["a text", { id: "a", type: "text", box, color: "ink", fontSize: 24, text: "Hi" }],
    ["a rectangle", { id: "a", type: "shape", shape: "rect", box, color: "white", text: "" }],
    ["a picture", { id: "a", type: "picture", box, assetId: "picture-1" }],
    ["a card", { id: "a", type: "card", box, target: { kind: "doc", docId } }],
  ])("finds %s anywhere in its box, and not beside it", (_name, item) => {
    expect(hits(item, 102, 102)).toBe(true);
    expect(hits(item, 298, 198)).toBe(true);
    expect(hits(item, 310, 150)).toBe(false);
  });

  it.each(["ellipse", "diamond"] as const)(
    "does not take the corner of a box for its %s",
    (shape) => {
      const item = { id: "a", type: "shape", shape, box, color: "white", text: "" } as const;
      expect(hits(item, 200, 150)).toBe(true);
      expect(hits(item, 105, 105)).toBe(false);
    },
  );

  it("finds a pen stroke near its line only", () => {
    const stroke = pen("a", [
      [100, 100],
      [300, 300],
    ]);
    expect(hits(stroke, 205, 200)).toBe(true);
    expect(hits(stroke, 280, 120)).toBe(false);
    expect(hits(pen("a", [[50, 50]]), 53, 50)).toBe(true);
  });

  it("finds an arrow along its curve, from further away on the board when zoomed out", () => {
    const item = arrow("a", [100, 100], [500, 100]);
    // The curve bows up by 13% of its length at its control point, half that in the middle.
    expect(hits(item, 300, 74)).toBe(true);
    expect(hits(item, 300, 130)).toBe(false);
    expect(hits(item, 300, 130, 0.1)).toBe(true);
  });

  it("finds a frame by its edge and its title, and leaves its inside to the board", () => {
    const frame = { id: "a", type: "frame", box, color: "white", text: "Ideas" } as const;
    expect(hits(frame, 100, 150)).toBe(true);
    expect(hits(frame, 120, 85)).toBe(true);
    expect(hits(frame, 200, 150)).toBe(false);
    // Zoomed out the title is as tall on the screen, so taller on the board.
    expect(hits(frame, 120, 20)).toBe(false);
    expect(hits(frame, 120, 20, 0.2)).toBe(true);
  });

  it("finds the one in front, and passes over what is not wanted", () => {
    const model = new BoardModel(boardWith([sticky("back", 0, 0), sticky("front", 50, 50)]));
    expect(itemAt(model, [75, 75], 1)?.id).toBe("front");
    expect(itemAt(model, [75, 75], 1, (item) => item.id !== "front")?.id).toBe("back");
    expect(itemAt(model, [400, 400], 1)).toBeNull();
  });

  it("selects what an area touches, a frame only when it is all inside", () => {
    const frame = {
      id: "frame",
      type: "frame",
      box: [0, 0, 400, 400],
      color: "white",
      text: "",
    } as const;
    const model = new BoardModel(
      boardWith([
        frame,
        sticky("in", 100, 100),
        sticky("out", 600, 600),
        // Its bounds cross the area, its line does not.
        arrow("far", [0, 390], [390, 0]),
      ]),
    );
    expect(itemsTouching(model, { left: 90, top: 90, right: 130, bottom: 130 })).toEqual(["in"]);
    expect(itemsTouching(model, { left: -30, top: -30, right: 420, bottom: 420 })).toEqual([
      "frame",
      "in",
      "far",
    ]);
  });
});
