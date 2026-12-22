import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardModel } from "../src/boardModel.ts";
import { boardPartOf, drawBoardPicture, longestPictureSide } from "../src/boardPicture.ts";
import { boardThemes } from "../src/boardTheme.ts";
import { deleteWhiteboardItems } from "@zeke/doc-format/whiteboardEditing";
import type { BoardCard } from "../src/cards.ts";
import { boardWith, cardItem, measure, ready, sticky } from "./helpers.ts";
import { recordingCanvas } from "./recordingCanvas.ts";

const modelOf = (items: ReadonlyArray<NewWhiteboardItem>) => new BoardModel(boardWith(items));

const partOf = (items: ReadonlyArray<NewWhiteboardItem>, ids: ReadonlySet<string> | null = null) =>
  boardPartOf(modelOf(items), ids);

describe("what an export draws", () => {
  it("is the board with room around it, at two pixels a unit", () => {
    const part = partOf([sticky("a", 100, 100), sticky("b", 500, 300)])!;
    expect(part).toMatchObject({ width: 1_160, height: 760, scale: 2, isReduced: false });
  });

  it("is the selection alone, with what lies in its frames", () => {
    const frame = {
      id: "frame",
      type: "frame",
      box: [0, 0, 400, 300],
      color: "white",
      text: "Plan",
    } as const;
    const items = [frame, sticky("in", 20, 20), sticky("out", 9_000, 0), cardItem("card")];
    const ids = (chosen: ReadonlyArray<string>) =>
      partOf(items, new Set(chosen))!
        .entries.map(({ id }) => id)
        .toSorted();
    expect(ids(["out"])).toEqual(["out"]);
    expect(ids(["frame"])).toEqual(["card", "frame", "in"]);
    // Its title stands over it.
    expect(partOf(items, new Set(["frame"]))!.bounds.top).toBeLessThan(-55);
  });

  it("is nothing for an empty board or selection", () => {
    expect(partOf([])).toBeNull();
    expect(partOf([sticky("a", 0, 0)], new Set())).toBeNull();
  });

  it("is made smaller to stay within the largest picture, whatever the board's shape", () => {
    for (const [x, y] of [
      [90_000, 0],
      [0, 900_000],
      [60_000, 60_000],
    ] as const) {
      const part = partOf([sticky("a", 0, 0), sticky("b", x, y)])!;
      expect(part.isReduced).toBe(true);
      expect(Math.max(part.width, part.height)).toBeLessThanOrEqual(longestPictureSide);
      expect(part.width * part.height).toBeLessThanOrEqual(32_100_000);
      expect(Math.min(part.width, part.height)).toBeGreaterThanOrEqual(1);
    }
  });
});

const draw = (
  items: ReadonlyArray<NewWhiteboardItem>,
  options: { readonly card?: BoardCard; readonly signal?: AbortSignal } = {},
) => {
  const model = modelOf(items);
  return drawBoardPicture(model, boardPartOf(model, null)!, {
    cardOf: () => options.card ?? { status: "locked" },
    measure,
    readPicture: () => Promise.resolve(null),
    signal: options.signal ?? new AbortController().signal,
  });
};

describe("drawing it", () => {
  let canvas: ReturnType<typeof recordingCanvas>;
  beforeEach(() => {
    vi.stubGlobal("Path2D", vi.fn<() => void>());
    canvas = recordingCanvas();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(canvas.context);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done, type) => {
      done(new Blob(["png"], { type: type ?? "" }));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is a PNG on a light background, a locked card still locked", async () => {
    const blob = await draw([sticky("a", 400, 0, { text: "Setup" }), cardItem("card")]);
    expect(blob.type).toBe("image/png");
    expect(canvas.calls.find(([name]) => name === "fillRect")!.at(-1)).toBe(
      boardThemes.light.board,
    );
    expect(new Set(canvas.texts())).toEqual(new Set(["Setup", "You can’t open this"]));
  });

  it("draws a card as the person sees it, and says when a picture is missing", async () => {
    const picture = {
      type: "picture",
      box: [0, 400, 200, 200],
      assetId: "50000000-0000-4000-8000-00000000000a",
    } as const;
    await draw([cardItem("card"), picture], { card: ready() });
    expect(canvas.texts()).toContain("Exit interviews");
    expect(canvas.texts()).toContain("Picture not available");
  });

  it("stops when it is given up, and draws the board as it was when it began", async () => {
    const stopped = new AbortController();
    stopped.abort();
    await expect(draw([sticky("a", 0, 0)], { signal: stopped.signal })).rejects.toThrow(/abort/i);
    const model = modelOf([sticky("a", 0, 0, { text: "Setup" })]);
    const part = boardPartOf(model, null)!;
    deleteWhiteboardItems(model.ydoc, ["a"]);
    await drawBoardPicture(model, part, {
      cardOf: () => ({ status: "locked" }),
      measure,
      readPicture: () => Promise.resolve(null),
      signal: new AbortController().signal,
    });
    expect(canvas.texts()).toContain("Setup");
  });
});
