// @vitest-environment jsdom
import {
  mergeStudioBoard,
  studioBoardFromYDoc,
  studioBoardToYDoc,
} from "@zeke/doc-format/whiteboardFile";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  whiteboardItemText,
  writeWhiteboardText,
} from "@zeke/doc-format/whiteboardEditing";
import type * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { TextBinding } from "../src/textBinding.ts";
import { at, boardWith, itemOf, openBoard, press, sticky } from "./helpers.ts";

/**
 * A change to a private whiteboard's file from elsewhere, merged into the
 * board while someone is using it.
 */

const outside = Symbol("outside");

/** A board in use, and `change`, which edits its file elsewhere and merges that in. */
const inUse = () => {
  const ydoc = boardWith([sticky("a", 0, 0, { text: "Setup" }), sticky("b", 300, 0)]);
  const board = openBoard(ydoc);
  let base = studioBoardFromYDoc(ydoc);
  const change = (edit: (elsewhere: Y.Doc) => void) => {
    const elsewhere = studioBoardToYDoc(base);
    edit(elsewhere);
    const theirs = studioBoardFromYDoc(elsewhere);
    mergeStudioBoard(ydoc, base, theirs, outside);
    base = theirs;
  };
  return { ...board, change };
};

describe("a change to the file from elsewhere", () => {
  it("lets a drag go on, and lands it by where the item is now", () => {
    const { controller, change, box, item } = inUse();
    controller.pointerDown(at(50, 50));
    controller.pointerMove(at(90, 50));
    change((elsewhere) => {
      moveWhiteboardItems(elsewhere, ["a"], 0, 200);
      deleteWhiteboardItems(elsewhere, ["b"]);
      addWhiteboardItems(elsewhere, [sticky("c", 600, 0)]);
    });
    expect(controller.gestureKind).not.toBeNull();
    controller.pointerMove(at(150, 50));
    controller.pointerUp(at(150, 50));
    expect(box("a")).toEqual([100, 200, 100, 100]);
    expect(item("b")).toBeUndefined();
    expect(item("c")).toBeDefined();
  });

  it("keeps the selection, the view and this person's undo", () => {
    const { controller, change, box, item } = inUse();
    controller.select(["a"]);
    press(controller, [50, 50], [90, 50]);
    controller.pointerUp(at(90, 50));
    controller.setView({ x: 40, y: 50, zoom: 2 });
    change((elsewhere) => {
      moveWhiteboardItems(elsewhere, ["b"], 0, 70);
      addWhiteboardItems(elsewhere, [sticky("c", 600, 0)]);
    });
    expect(box("a")).toEqual([40, 0, 100, 100]);
    expect([...controller.selected]).toEqual(["a"]);
    expect(controller.view).toEqual({ x: 40, y: 50, zoom: 2 });
    expect(controller.snapshot().canUndo).toBe(true);
    controller.undo();
    expect(box("a")).toEqual([0, 0, 100, 100]);
    expect(box("b")).toEqual([300, 70, 100, 100]);
    expect(item("c")).toBeDefined();
    expect(controller.snapshot().canUndo).toBe(false);
  });

  it("goes in around what someone types, their caret by their words", () => {
    const board = inUse();
    const { ydoc, change } = board;
    const field = document.createElement("textarea");
    document.body.append(field);
    const binding = new TextBinding({
      field,
      text: whiteboardItemText(ydoc, "a")!,
      edit: (write) => write(whiteboardItemText(ydoc, "a")!, "me"),
      allows: () => true,
      onChange: () => undefined,
    });
    field.value = "Setup is slow";
    field.setSelectionRange(13, 13);
    field.dispatchEvent(new Event("input"));
    change((elsewhere) => writeWhiteboardText(whiteboardItemText(elsewhere, "a")!, "1. Setup"));
    expect(field.value).toBe("1. Setup is slow");
    expect(field.selectionStart).toBe(16);
    expect(itemOf(board, "a", "sticky").text).toBe("1. Setup is slow");
    binding.destroy();
    field.remove();
  });
});
