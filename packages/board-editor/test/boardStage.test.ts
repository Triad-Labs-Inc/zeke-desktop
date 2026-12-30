import { fireEvent } from "@testing-library/react";
import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import {
  readWhiteboardFromYDoc,
  whiteboardItemText,
  writeWhiteboardText,
} from "@zeke/doc-format/whiteboardEditing";
import { whiteboardMaxItems } from "@zeke/shared/whiteboard";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { boardRefusals } from "../src/boardEdits.ts";
import { BoardStage } from "../src/boardStage.ts";
import { boardCapacityBytes } from "../src/fullness.ts";
import type { BoardPictureHost } from "../src/pictures.ts";
import { boardWith, sticky } from "./helpers.ts";

const closing: Array<() => void> = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
  vi.restoreAllMocks();
});

const mouse = 1;
const finger = 2;
/** The bits of `buttons`. */
const [left, right] = [1, 2];

const at = (x: number, y: number, more: object = {}) => ({
  pointerId: mouse,
  button: -1,
  buttons: left,
  clientX: x,
  clientY: y,
  ...more,
});

/** A board in the page at 100%, its origin in the corner. */
const open = (board: ReadonlyArray<NewWhiteboardItem> | Y.Doc) => {
  const ydoc = board instanceof Y.Doc ? board : boardWith(board);
  const root = document.createElement("div");
  const surface = document.createElement("div");
  surface.tabIndex = 0;
  const scene = document.createElement("canvas");
  const over = document.createElement("canvas");
  const field = document.createElement("textarea");
  field.hidden = true;
  const popup = document.createElement("button");
  surface.append(scene, over, field);
  root.append(surface, popup);
  document.body.append(root);
  const stage = new BoardStage({
    elements: { root, surface, scene, over, field },
    ydoc,
    boardId: "board",
    canEdit: true,
    onCursor: () => undefined,
    onDrawn: () => undefined,
    onComment: () => undefined,
  });
  stage.controller.setView({ x: 0, y: 0, zoom: 1 });
  closing.push(() => {
    stage.destroy();
    root.remove();
  });
  return {
    stage,
    controller: stage.controller,
    surface,
    popup,
    down: (x: number, y: number, more: object = {}) =>
      fireEvent.pointerDown(surface, at(x, y, { button: 0, ...more })),
    move: (x: number, y: number, more: object = {}) =>
      fireEvent.pointerMove(surface, at(x, y, more)),
    up: (x: number, y: number, more: object = {}) =>
      fireEvent.pointerUp(surface, at(x, y, { button: 0, buttons: 0, ...more })),
    items: () => readWhiteboardFromYDoc(ydoc).items,
    dragged: () => stage.controller.placement().boxes.get("a")?.slice(0, 2),
  };
};

const one = [sticky("a", 100, 100)];

describe("the pointer that drags", () => {
  it("goes on through a click of another button", () => {
    const { down, move, up, items, dragged } = open(one);
    down(150, 150);
    move(200, 150);
    move(200, 150, { button: 2, buttons: left | right });
    up(200, 150, { button: 2, buttons: left });
    move(250, 150);
    expect(dragged()).toEqual([200, 100]);
    up(250, 150);
    expect(items()).toMatchObject([{ box: [200, 100, 100, 100] }]);
  });

  it("lets go with its own button, though another is still down", () => {
    const { controller, down, move, up, items } = open(one);
    down(150, 150);
    move(200, 150, { buttons: left | right });
    move(250, 150, { button: 0, buttons: right });
    expect(controller.gestureKind).toBeNull();
    move(400, 400, { buttons: right });
    up(400, 400, { button: 2 });
    expect(items()).toMatchObject([{ box: [200, 100, 100, 100] }]);
  });

  it("is the only one heard until it lets go", () => {
    const { surface, down, move, up, items, dragged } = open(one);
    const other = { pointerId: finger };
    down(150, 150);
    move(250, 150);
    down(600, 600, other);
    move(700, 700, other);
    up(700, 700, other);
    fireEvent.pointerCancel(surface, other);
    fireEvent(surface, new PointerEvent("lostpointercapture", other));
    expect(dragged()).toEqual([200, 100]);
    up(250, 150);
    expect(items()).toMatchObject([{ box: [200, 100, 100, 100] }]);
  });

  it("draws where the browser cannot tell the places passed in between", () => {
    const { controller, surface, down, up, items } = open([]);
    controller.setTool("pen");
    down(100, 100);
    const move = new PointerEvent("pointermove", {
      pointerId: mouse,
      buttons: left,
      clientX: 200,
      clientY: 160,
    });
    Object.defineProperty(move, "getCoalescedEvents", { value: undefined });
    fireEvent(surface, move);
    expect(controller.preview.stroke?.points).toHaveLength(2);
    up(200, 160);
    expect(items()).toMatchObject([{ type: "pen", box: [100, 100, 100, 60] }]);
  });
});

describe("settling the board", () => {
  it("writes what is being composed, though another changed the note meanwhile", () => {
    const ydoc = boardWith(one);
    const { stage, controller, surface, items } = open(ydoc);
    const field = surface.querySelector("textarea")!;
    controller.editText("a");
    fireEvent.compositionStart(field);
    writeWhiteboardText(whiteboardItemText(ydoc, "a")!, "Jonah ");
    field.value += "typed";
    fireEvent.input(field);
    expect(items()).toMatchObject([{ text: "Jonah " }]);
    stage.settle();
    expect(JSON.stringify(items())).toContain("typed");
    expect(controller.editing).toBeNull();
  });

  it("writes a move by the arrow keys at once, and keeps a stroke", () => {
    const { stage, controller, down, move, items } = open(one);
    controller.select(["a"]);
    controller.nudge(1, 0, true);
    expect(items()).toMatchObject([{ box: [100, 100, 100, 100] }]);
    stage.settle();
    expect(items()).not.toMatchObject([{ box: [100, 100, 100, 100] }]);

    controller.setTool("pen");
    down(300, 300);
    move(350, 300);
    move(400, 360);
    stage.settle();
    expect(items().map(({ type }) => type)).toEqual(["sticky", "pen"]);
  });
});

describe("a press whose release is never heard", () => {
  const interruptions: ReadonlyArray<readonly [string, (surface: HTMLElement) => void]> = [
    [
      "the pointer is taken away",
      (surface) => fireEvent(surface, new PointerEvent("lostpointercapture", { pointerId: mouse })),
    ],
    [
      "the window is left",
      () => {
        vi.spyOn(document, "hasFocus").mockReturnValue(false);
        fireEvent.blur(window);
      },
    ],
  ];

  it.each(interruptions)("gives up a drag when %s", (_name, interrupt) => {
    const { controller, surface, down, move, up, items } = open(one);
    down(150, 150);
    move(250, 150);
    interrupt(surface);
    expect(controller.gestureKind).toBeNull();
    move(400, 400);
    up(400, 400);
    expect(items()).toMatchObject([{ box: [100, 100, 100, 100] }]);
  });

  it.each(interruptions)("keeps what was drawn of a stroke when %s", (_name, interrupt) => {
    const { controller, surface, down, move, items } = open([]);
    controller.setTool("pen");
    down(100, 100);
    move(150, 100);
    move(200, 160);
    interrupt(surface);
    expect(controller.gestureKind).toBeNull();
    move(400, 400);
    expect(items()).toMatchObject([{ type: "pen", box: [100, 100, 100, 60] }]);
  });

  it("is not what follows an ordinary release", () => {
    const { surface, down, move, up, items } = open(one);
    down(150, 150);
    move(250, 150);
    up(250, 150);
    fireEvent(surface, new PointerEvent("lostpointercapture", { pointerId: mouse }));
    expect(items()).toMatchObject([{ box: [200, 100, 100, 100] }]);
  });

  it("is not a change of focus within the window", () => {
    const { popup, down, move, dragged } = open(one);
    down(150, 150);
    move(250, 150);
    popup.focus();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    fireEvent.blur(window);
    expect(dragged()).toEqual([200, 100]);
  });
});

/** A host whose uploads wait, one at a time, until the test lets them finish. */
const slowHost = () => {
  const waiting: Array<() => void> = [];
  const upload = vi.fn<NonNullable<BoardPictureHost["upload"]>>(
    () =>
      new Promise((resolve) => {
        waiting.push(() =>
          resolve({ assetId: `asset-${waiting.length}`, width: 100, height: 100 }),
        );
      }),
  );
  return {
    upload,
    host: { resolve: () => Promise.reject(new Error("not drawn")), upload },
    finish: () => waiting.at(-1)!(),
  };
};

describe("adding several pictures", () => {
  const files = ["a", "b", "c"].map(
    (name) => new File(["x"], `${name}.png`, { type: "image/png" }),
  );
  it("stores and places each while the person may edit", async () => {
    const { stage, items } = open([]);
    const { upload, host, finish } = slowHost();
    stage.setPictures(host);
    const added = stage.addPictures(files);
    for (const count of [1, 2, 3]) {
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(count));
      finish();
    }
    await added;
    expect(items()).toHaveLength(3);
  });

  it("stores no more once the person may no longer edit, or the board closed", async () => {
    for (const end of [
      ({ controller }: BoardStage) => controller.setCanEdit(false),
      (stage: BoardStage) => stage.destroy(),
    ]) {
      const { stage, items } = open([]);
      const { upload, host, finish } = slowHost();
      stage.setPictures(host);
      const added = stage.addPictures(files);
      end(stage);
      finish();
      await added;
      expect(upload).toHaveBeenCalledTimes(1);
      expect(items()).toEqual([]);
    }
  });

  it("stores none the board has no room for, and says so", async () => {
    const { stage, controller, items } = open(
      Array.from({ length: whiteboardMaxItems - 1 }, (_, index) => sticky(`s${index}`, index, 0)),
    );
    const { upload, host, finish } = slowHost();
    stage.setPictures(host);
    const added = stage.addPictures(files);
    finish();
    await added;
    expect(upload).toHaveBeenCalledTimes(1);
    expect(items()).toHaveLength(whiteboardMaxItems);
    expect(controller.snapshot().notice).toBe(boardRefusals.tooManyItems);
  });

  it("stores none when the board's bytes are used up, and says so", async () => {
    const ydoc = boardWith([]);
    ydoc.getMap("other").set("filling", "x".repeat(boardCapacityBytes));
    const { stage, controller } = open(ydoc);
    const { upload, host } = slowHost();
    stage.setPictures(host);
    await stage.addPictures(files);
    expect(upload).not.toHaveBeenCalled();
    expect(controller.snapshot().notice).toBe(boardRefusals.tooLarge);
  });
});
