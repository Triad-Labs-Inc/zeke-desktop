import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardThemes } from "../src/boardTheme.ts";
import { ItemPainter } from "../src/itemPainter.ts";
import { PictureStore } from "../src/pictures.ts";
import { ScenePainter } from "../src/scenePainter.ts";
import { recordingCanvas } from "./recordingCanvas.ts";
import { arrow, at, boardWith, measure, openBoard, pen, press, sticky } from "./helpers.ts";

const paintable = (
  items: ReadonlyArray<NewWhiteboardItem>,
  pictures = new PictureStore(() => undefined),
) => {
  const { controller } = openBoard(boardWith(items));
  const scene = recordingCanvas();
  const over = recordingCanvas();
  const painter = new ScenePainter(
    scene.context,
    over.context,
    new ItemPainter(scene.context, measure, pictures),
  );
  return {
    controller,
    scene,
    over,
    draw: (pixelRatio = 1) => {
      scene.calls.length = 0;
      over.calls.length = 0;
      const isRough = painter.drawScene(controller, pixelRatio);
      painter.drawOver(controller, pixelRatio);
      return isRough;
    },
  };
};

const notes = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    sticky(`s${index}`, (index % 10) * 110, Math.floor(index / 10) * 110, { text: "Note" }),
  );

const priya = (x: number) => ({
  id: "p",
  name: "Priya",
  color: "#2F7D4F",
  cursor: { pointer: { x, y: 150 }, itemIds: ["a"], drag: null, stroke: null },
});

beforeEach(() => {
  vi.stubGlobal("Path2D", vi.fn());
  vi.stubGlobal("DOMMatrix", vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("drawing the board", () => {
  it("draws a dot, and a short straight stroke, as wide as the pen", () => {
    const { draw, scene, controller } = paintable([
      pen("dot", [[100, 100]], 6),
      pen(
        "dash",
        [
          [300, 100],
          [304, 100],
        ],
        2,
      ),
    ]);
    draw();
    const inked = () =>
      scene.calls
        .filter(([name, x]) => name === "fillRect" && Number(x) > 50)
        .map(([, ...rect]) => rect.slice(0, 4));
    expect(inked()).toEqual([
      [97, 97, 6, 6],
      [299, 99, 6, 2],
    ]);
    expect(controller.model.item("dot")).toMatchObject({ box: [100, 100, 0, 0] });
  });

  it("draws a dot and a dash large enough to see by their outline, not as a patch", () => {
    const { draw, scene } = paintable([
      pen("dot", [[100, 100]], 9),
      pen(
        "dash",
        [
          [300, 100],
          [304, 100],
        ],
        5,
      ),
    ]);
    draw();
    expect(scene.calls.filter(([name, x]) => name === "fillRect" && Number(x) > 50)).toEqual([]);
    expect(scene.calls.filter(([name]) => name === "fill")).toHaveLength(2);
  });

  it("draws what shows and leaves out what does not", () => {
    const { draw, scene } = paintable([
      sticky("in", 100, 100, { text: "Here" }),
      sticky("out", 5_000, 100, { text: "There" }),
    ]);
    draw();
    expect(scene.texts()).toEqual(["Here"]);
  });

  it("draws many items roughly while the zoom moves, and sharp again once it rests", () => {
    const { controller, draw, scene } = paintable(notes(40));
    controller.setView({ x: 0, y: 0, zoom: 0.4 });
    expect(draw(2)).toBe(false);
    expect(scene.canvas).toEqual({ width: 2_000, height: 1_600 });
    controller.setView({ x: 0, y: 0, zoom: 0.41 });
    expect(draw(2)).toBe(true);
    expect(scene.canvas).toEqual({ width: 1_000, height: 800 });
    expect(scene.texts()).toEqual([]);
    expect(draw(2)).toBe(false);
    expect(scene.canvas).toEqual({ width: 2_000, height: 1_600 });
    expect(scene.texts()).toHaveLength(40);

    // Moving the view, and a few items, cost no more than a frame.
    controller.setView({ x: 5, y: 0, zoom: 0.41 });
    expect(draw(2)).toBe(false);
    const few = paintable(notes(5));
    few.draw(2);
    few.controller.setView({ x: 0, y: 0, zoom: 0.5 });
    expect(few.draw(2)).toBe(false);
  });

  it("draws an item too small to read as a plain patch of its colour", () => {
    const { controller, draw, scene } = paintable([sticky("a", 100, 100, { text: "Here" })]);
    controller.setView({ x: 0, y: 0, zoom: 0.1 });
    draw();
    expect(scene.texts()).toEqual([]);
    expect(scene.calls).toContainEqual([
      "fillRect",
      100,
      100,
      100,
      100,
      boardThemes.light.fills.yellow,
    ]);
  });

  it("draws an item where it is dragged to, in front of the others", () => {
    const { controller, draw, scene } = paintable([
      sticky("a", 100, 100, { text: "Carried" }),
      sticky("b", 300, 100, { text: "Lying" }),
    ]);
    press(controller, [150, 150], [350, 190]);
    draw();
    expect(scene.texts()).toEqual(["Lying", "Carried"]);
    expect(scene.calls).toContainEqual(expect.arrayContaining(["translate", 300, 140]));
  });

  it("leaves the text being typed to the text field", () => {
    const { controller, draw, scene } = paintable([sticky("a", 100, 100, { text: "Here" })]);
    controller.editText("a");
    draw();
    expect(scene.texts()).toEqual([]);
  });

  it("names someone who holds an item once: under it, not at their pointer too", () => {
    const { controller, draw, over } = paintable([sticky("a", 100, 100)]);
    controller.setReducedMotion(true);
    controller.setPeople([priya(150)]);
    controller.advance(0);
    draw();
    expect(over.texts()).toEqual(["Priya"]);
    controller.setPeople([priya(600)]);
    controller.advance(16);
    draw();
    expect(over.texts()).toEqual(["Priya", "Priya"]);
  });
});

const frame = (id: string, box: readonly [number, number, number, number]) =>
  ({ id, type: "frame", box, color: "ink", text: "Ideas" }) satisfies NewWhiteboardItem;
const rings = (over: ReturnType<typeof recordingCanvas>) =>
  over.calls.filter(([name]) => name === "roundRect").map(([, ...rect]) => rect.slice(0, 4));

describe("what an agent changed", () => {
  it("gets a ring as thick at every zoom, for as long as it is looked at", () => {
    const { controller, draw, over } = paintable([sticky("a", 100, 100), sticky("b", 300, 100)]);
    controller.setChangedItems([
      { id: "a", kind: "added" },
      { id: "gone", kind: "changed" },
    ]);
    draw();
    expect(rings(over)).toEqual([[95, 95, 110, 110]]);
    expect(over.context.strokeStyle).toBe(boardThemes.light.changed);
    expect(over.context.lineWidth).toBe(2);
    controller.setView({ x: 0, y: 0, zoom: 0.5 });
    draw();
    expect(rings(over)).toEqual([[90, 90, 120, 120]]);
    expect(over.context.lineWidth).toBe(4);
    controller.setChangedItems([]);
    draw();
    expect(rings(over)).toEqual([]);
  });

  it("keeps its ring while someone drags it, and is not held by anyone", () => {
    const { controller, draw, over } = paintable([sticky("a", 100, 100)]);
    controller.setChangedItems([{ id: "a", kind: "moved" }]);
    press(controller, [150, 150], [250, 150]);
    draw();
    expect(rings(over)).toContainEqual([195, 95, 110, 110]);
    expect(over.texts()).toEqual([]);
    expect(controller.people.shown()).toEqual([]);
  });

  it("follows an arrow, and rings a frame once for all that came with it", () => {
    const { controller, draw, over } = paintable([
      frame("f", [0, 0, 400, 400]),
      sticky("in", 50, 50),
      sticky("other", 200, 50),
      arrow("line", [500, 100], [700, 100]),
    ]);
    controller.setChangedItems([
      { id: "f", kind: "added" },
      { id: "in", kind: "added" },
      { id: "other", kind: "changed" },
      { id: "line", kind: "added" },
    ]);
    expect(controller.outlined).toEqual(["f", "other", "line"]);
    draw();
    expect(rings(over)).toHaveLength(2);
    expect(over.calls.filter(([name]) => name === "stroke")).toHaveLength(4);
    controller.edits.delete(["other"]);
    expect(controller.outlined).toEqual(["f", "line"]);
  });
});

describe("redrawing", () => {
  it("asks for the items only when they change, not as a pointer passes", () => {
    const onRedraw = vi.fn<(scene: boolean) => void>();
    const { controller } = openBoard(boardWith([sticky("a", 100, 100)]), { onRedraw });
    onRedraw.mockClear();
    controller.pointerMove(at(500, 500));
    controller.setPeople([]);
    expect(onRedraw.mock.calls.flat()).not.toContain(true);
    controller.panBy(1, 0);
    expect(onRedraw).toHaveBeenLastCalledWith(true);
  });
});

const picture = (id: string, x: number): NewWhiteboardItem => ({
  id,
  type: "picture",
  assetId: id,
  box: [x, 100, 100, 100],
});

/** A board of pictures side by side, and what it asks of its host. */
const album = (ids: ReadonlyArray<string>, load?: () => Promise<HTMLImageElement>) => {
  const onLoad = vi.fn<() => void>();
  const pictures = new PictureStore(onLoad, load ?? (() => Promise.resolve(new Image())));
  const resolve = vi.fn<(assetId: string) => Promise<string>>((id) => Promise.resolve(id));
  pictures.setHost({ resolve, upload: () => Promise.resolve(null) });
  const { controller, draw } = paintable(
    ids.map((id, index) => picture(id, index % 9)),
    pictures,
  );
  return {
    controller,
    draw,
    onLoad,
    resolve,
    add: (id: string, x = 0) => controller.edits.add([picture(id, x)]),
  };
};
const many = Array.from({ length: 300 }, (_, index) => `p${index}`);

describe("pictures", () => {
  it("are loaded once when drawn, and tried again after they failed", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const onLoad = vi.fn<() => void>();
    const store = new PictureStore(onLoad, () => Promise.resolve(new Image()));
    const resolve = vi
      .fn<(assetId: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue("blob:1");
    store.setHost({ resolve, upload: () => Promise.resolve(null) });
    expect(store.get("p").status).toBe("loading");
    store.get("p");
    await vi.waitFor(() => expect(onLoad).toHaveBeenCalledTimes(1));
    expect(store.get("p").status).toBe("failed");
    expect(resolve).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    store.get("p");
    await vi.waitFor(() => expect(store.get("p").status).toBe("ready"));
    expect(resolve).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("are all kept while they show, though there are many and one more comes in front", async () => {
    const { draw, add, onLoad, resolve } = album(many);
    draw();
    await vi.waitFor(() => expect(onLoad).toHaveBeenCalledTimes(300));
    add("new");
    draw();
    await vi.waitFor(() => expect(onLoad).toHaveBeenCalledTimes(301));
    draw();
    draw();
    expect(resolve).toHaveBeenCalledTimes(301);
  });

  it("are let go once they no longer show", async () => {
    const { controller, draw, add, onLoad, resolve } = album(many);
    draw();
    await vi.waitFor(() => expect(onLoad).toHaveBeenCalledTimes(300));
    controller.setView({ x: 5_000, y: 0, zoom: 1 });
    for (const id of ["q0", "q1", "q2"]) {
      add(id, 5_100);
      draw();
    }
    controller.setView({ x: 0, y: 0, zoom: 1 });
    draw();
    expect(resolve.mock.calls.filter(([id]) => id === "p0")).toHaveLength(2);
  });

  it("are let go by the very drawing that no longer shows them, with none to load", async () => {
    const { controller, draw, onLoad, resolve } = album(many);
    draw();
    await vi.waitFor(() => expect(onLoad).toHaveBeenCalledTimes(300));
    controller.setView({ x: 5_000, y: 0, zoom: 1 });
    draw();
    controller.setView({ x: 0, y: 0, zoom: 1 });
    draw();
    expect(resolve).toHaveBeenCalledTimes(400);
  });

  it("are let go though the first of them failed and is asked for again", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    let loads = 0;
    const { controller, draw, onLoad, resolve } = album(many, () => {
      loads += 1;
      return loads === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(new Image());
    });
    draw();
    await vi.waitFor(() => expect(onLoad).toHaveBeenCalledTimes(300));
    controller.edits.delete(many.slice(1));
    controller.setView({ x: 5_000, y: 0, zoom: 1 });
    draw();
    vi.advanceTimersByTime(20_000);
    controller.setView({ x: 0, y: 0, zoom: 1 });
    // The failed one is asked for again here, and that must not shield those no longer shown.
    draw();
    controller.undo();
    draw();
    expect(resolve.mock.calls.filter(([id]) => id === "p1")).toHaveLength(2);
    vi.useRealTimers();
  });

  it("are not replaced by an answer from before they were cleared", async () => {
    const onLoad = vi.fn<() => void>();
    const store = new PictureStore(onLoad, () => Promise.resolve(new Image()));
    const answers: Array<PromiseWithResolvers<string>> = [];
    const resolve = () => {
      const answer = Promise.withResolvers<string>();
      answers.push(answer);
      return answer.promise;
    };
    store.setHost({ resolve, upload: () => Promise.resolve(null) });
    store.get("p");
    store.clear();
    store.get("p");
    answers[1]!.resolve("blob:2");
    await vi.waitFor(() => expect(store.get("p").status).toBe("ready"));
    answers[0]!.reject(new Error("gone"));
    await new Promise((done) => setTimeout(done));
    expect(store.get("p").status).toBe("ready");
    expect(onLoad).toHaveBeenCalledTimes(1);
  });
});
