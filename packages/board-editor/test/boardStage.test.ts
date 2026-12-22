import { fireEvent } from "@testing-library/react";
import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { readWhiteboardFromYDoc } from "@zeke/doc-format/whiteboardEditing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardStage } from "../src/boardStage.ts";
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
const open = (items: ReadonlyArray<NewWhiteboardItem>) => {
  const ydoc = boardWith(items);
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
  });
  stage.controller.setView({ x: 0, y: 0, zoom: 1 });
  closing.push(() => {
    stage.destroy();
    root.remove();
  });
  return {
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
