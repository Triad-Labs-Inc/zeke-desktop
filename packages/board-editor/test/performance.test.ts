import { moveWhiteboardItems, type NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { beforeAll, describe, expect, it } from "vitest";
import { BoardModel } from "../src/boardModel.ts";
import { itemAt, itemsTouching } from "../src/hitTesting.ts";
import { inReadingOrder } from "../src/readingOrder.ts";
import { boxTextLayout } from "../src/textLayout.ts";
import { arrow, boardWith, measure, pen, sticky } from "./helpers.ts";

/** Five thousand items: mostly stickies, with arrows between them and strokes. */
const many = (): ReadonlyArray<NewWhiteboardItem> =>
  Array.from({ length: 5_000 }, (_, index) => {
    const [x, y] = [(index % 100) * 170, Math.floor(index / 100) * 170];
    if (index % 20 === 19) return arrow(`i${index}`, `i${index - 1}`, `i${index - 3}`);
    if (index % 20 === 13) {
      return pen(
        `i${index}`,
        Array.from({ length: 40 }, (_unused, step) => [x + step * 3, y + (step % 7) * 9] as const),
      );
    }
    return sticky(`i${index}`, x, y, { size: 148, text: `Note ${index}` });
  });

/** The quickest of a few runs of `work`, in milliseconds: what the machine can do, not its worst moment. */
const quickest = (work: () => void) => {
  let best = Infinity;
  for (let run = 0; run < 5; run += 1) {
    const start = performance.now();
    work();
    best = Math.min(best, performance.now() - start);
  }
  return best;
};

// Each bound is many times what a laptop takes, so only a change in kind fails it.
describe("a board of five thousand items", () => {
  let model: BoardModel;
  beforeAll(() => {
    model = new BoardModel(boardWith(many()));
  });

  it("finds what is under a thousand places well within a second", () => {
    const took = quickest(() => {
      for (let index = 0; index < 1_000; index += 1) {
        itemAt(model, [(index * 37) % 17_000, (index * 91) % 8_500], 1);
      }
    });
    expect(took).toBeLessThan(200);
  });

  it("reads one changed item, not the board", () => {
    const reads = model.readCount;
    const took = quickest(() => {
      for (let index = 0; index < 100; index += 1) {
        moveWhiteboardItems(model.ydoc, [`i${index * 40}`], 1, 0);
      }
    });
    expect(model.readCount - reads).toBe(500);
    expect(took).toBeLessThan(200);
  });

  it("picks out what a window shows, near and far, within a frame", () => {
    const near = quickest(() => {
      for (let index = 0; index < 100; index += 1) {
        model.within({ left: index * 100, top: 500, right: index * 100 + 1_400, bottom: 1_400 });
      }
    });
    expect(near / 100).toBeLessThan(5);
    const all = { left: -100, top: -100, right: 20_000, bottom: 10_000 };
    expect(quickest(() => model.within(all))).toBeLessThan(16);
    expect(model.within(all)).toHaveLength(5_000);
    expect(quickest(() => itemsTouching(model, all))).toBeLessThan(50);
  });

  it("lays out every text at once within a moment", () => {
    const items = model.ordered.flatMap(({ item }) =>
      item.type === "sticky"
        ? [{ ...item, text: `${item.text}: too many permissions up front, and nobody to ask` }]
        : [],
    );
    const took = quickest(() => {
      for (const item of items) boxTextLayout(item, item.box, "clean", measure);
    });
    expect(took).toBeLessThan(1_000);
  });

  it("puts everything in reading order without a noticeable wait", () => {
    expect(quickest(() => inReadingOrder(model.ordered))).toBeLessThan(100);
  });
});
