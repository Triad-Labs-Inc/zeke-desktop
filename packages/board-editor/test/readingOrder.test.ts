import { describe, expect, it } from "vitest";
import { BoardModel } from "../src/boardModel.ts";
import { describeItem, inReadingOrder } from "../src/readingOrder.ts";
import { arrow, boardWith, pen, sticky } from "./helpers.ts";

describe("reading a board", () => {
  it("goes row by row, whatever the order things were made in", () => {
    const model = new BoardModel(
      boardWith([
        sticky("below", 0, 300),
        sticky("right", 200, -20),
        sticky("left", 0, 10),
        sticky("belowRight", 200, 320),
      ]),
    );
    expect(inReadingOrder(model.ordered)).toEqual(["left", "right", "below", "belowRight"]);
  });

  it("does not take a tall frame for one row", () => {
    const model = new BoardModel(
      boardWith([
        sticky("second", 10, 700),
        sticky("first", 300, 20),
        { id: "frame", type: "frame", box: [0, 0, 900, 2_000], color: "white", text: "Plan" },
      ]),
    );
    expect(inReadingOrder(model.ordered)).toEqual(["frame", "first", "second"]);
  });

  it("says what each item is and holds", () => {
    const model = new BoardModel(
      boardWith([
        sticky("a", 0, 0, { text: "Setup\n takes  long" }),
        sticky("b", 300, 0),
        arrow("to", "a", "b"),
        pen("line", [[0, 0]]),
      ]),
    );
    const said = ["a", "b", "to", "line"].map((id) =>
      describeItem(model, model.item(id)!, () => ({ status: "loading" })),
    );
    expect(said).toEqual([
      "Sticky, Setup takes long",
      "Sticky, empty",
      "Arrow from Sticky, Setup takes long to Sticky, empty",
      "Drawing",
    ]);
  });
});
