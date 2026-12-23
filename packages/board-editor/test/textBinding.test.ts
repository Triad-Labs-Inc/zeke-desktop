import { whiteboardItemText } from "@zeke/doc-format/whiteboardEditing";
import { whiteboardMaxTextLength } from "@zeke/shared/whiteboard";
import type * as Y from "yjs";
import { describe, expect, it, vi } from "vitest";
import { BoardEdits, boardRefusals } from "../src/boardEdits.ts";
import { BoardModel } from "../src/boardModel.ts";
import { boardCapacityBytes } from "../src/fullness.ts";
import { TextBinding } from "../src/textBinding.ts";
import { boardWith, copyOf, filledBoard, measure, openBoard, sticky } from "./helpers.ts";

/** A sticky being typed in, on this copy, with someone else's copy of the board beside it. */
const typingIn = (
  text: string,
  options: { readonly isFull?: boolean; readonly ydoc?: Y.Doc; readonly isPhone?: boolean } = {},
) => {
  const ydoc = options.ydoc ?? boardWith([sticky("a", 0, 0, { text })]);
  const { other, sync } = copyOf(ydoc);
  const board = openBoard(ydoc);
  const refuse = vi.fn<(message: string) => void>();
  const edits =
    options.isFull === true
      ? new BoardEdits(new BoardModel(ydoc), {
          canEdit: () => true,
          hasRoom: () => false,
          hasRoomToChange: () => false,
          refuse,
          measure,
        })
      : board.controller.edits;
  const field = document.createElement("textarea");
  const mine = whiteboardItemText(ydoc, "a")!;
  const binding = new TextBinding({
    field,
    text: mine,
    edit: (write) => edits.type("a", write),
    allows: (next, current) => edits.allowsText(next, current),
    onChange: () => undefined,
    writesComposing: options.isPhone === true,
  });
  return {
    board,
    refuse,
    binding,
    field,
    mine,
    /** Types over `start` to `end` as a browser does: the field changes, then says so. */
    type: (inserted: string, start: number, end = start) => {
      field.setRangeText(inserted, start, end, "end");
      field.dispatchEvent(new Event("input"));
    },
    compose: (kind: "start" | "end") => {
      field.dispatchEvent(new Event(`composition${kind}`));
    },
    they: (write: (text: Y.Text) => void) => {
      write(whiteboardItemText(other, "a")!);
      sync();
    },
    theirs: () => {
      sync();
      return whiteboardItemText(other, "a")!.toJSON();
    },
  };
};

describe("typing in an item", () => {
  it("writes only what changed", () => {
    const { mine, type } = typingIn("Hello world");
    const deltas: Array<unknown> = [];
    mine.observe((event) => deltas.push(event.delta));
    type("big ", 6);
    type("", 0, 1);
    expect(mine.toJSON()).toBe("ello big world");
    expect(deltas).toEqual([[{ retain: 6 }, { insert: "big " }], [{ delete: 1 }]]);
  });

  it("keeps the caret by the same words when others write before, after and at it", () => {
    const { field, they } = typingIn("Hello world");
    field.setSelectionRange(5, 5);
    they((text) => text.insert(0, "Oh! "));
    expect(field.value).toBe("Oh! Hello world");
    expect(field.selectionStart).toBe(9);
    they((text) => text.insert(15, "!"));
    expect(field.selectionStart).toBe(9);
    they((text) => text.insert(9, " there"));
    expect(field.value).toBe("Oh! Hello there world!");
    expect(field.selectionStart).toBe(9);
    they((text) => text.delete(0, 12));
    expect(field.selectionStart).toBe(0);
  });

  it("keeps a selection around the same words", () => {
    const { field, they } = typingIn("one two three");
    field.setSelectionRange(4, 7);
    they((text) => {
      text.delete(0, 4);
      text.insert(3, " and");
    });
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("two");
  });

  it("merges two people typing in one sticky at once", () => {
    const { type, they, theirs, mine } = typingIn("middle");
    type("start ", 0);
    they((text) => text.insert(text.length, " end"));
    expect(mine.toJSON()).toBe("start middle end");
    expect(theirs()).toBe("start middle end");
  });

  it("leaves an input method alone, and puts its text where its place is by then", () => {
    const { field, type, compose, they, mine, theirs } = typingIn("ab cd");
    compose("start");
    type("に", 3);
    they((text) => text.insert(0, ">> "));
    // Neither side has changed the other's text yet.
    expect(field.value).toBe("ab にcd");
    expect(mine.toJSON()).toBe(">> ab cd");
    type("日本", 3, 4);
    they((text) => text.delete(6, 1));
    compose("end");
    expect(mine.toJSON()).toBe(">> ab 日本d");
    expect(field.value).toBe(">> ab 日本d");
    expect(field.selectionStart).toBe(8);
    expect(theirs()).toBe(">> ab 日本d");
  });

  it("composes over a selection without deleting what someone added within it", () => {
    const { type, compose, they, mine } = typingIn("abcdef");
    compose("start");
    type("X", 1, 5);
    they((text) => text.insert(3, "__"));
    compose("end");
    expect(mine.toJSON()).toBe("aX__f");
  });

  it("writes each word of a phone's keyboard as it is composed, and none twice", () => {
    const { field, mine, type, compose } = typingIn("I am ", { isPhone: true });
    compose("start");
    type("he", 5);
    expect(mine.toJSON()).toBe("I am he");
    type("here", 5, 7);
    expect(mine.toJSON()).toBe("I am here");
    compose("end");
    field.dispatchEvent(new Event("input"));
    expect(mine.toJSON()).toBe("I am here");
    expect(field.value).toBe("I am here");
  });

  it("holds a phone's composition back once someone else types, and then puts it in its place", () => {
    const { field, mine, type, compose, they } = typingIn("one two", { isPhone: true });
    compose("start");
    type("!", 7);
    they((text) => text.insert(0, "Say: "));
    expect(field.value).toBe("one two!");
    type("!?", 7, 8);
    expect(mine.toJSON()).toBe("Say: one two!");
    compose("end");
    expect(mine.toJSON()).toBe("Say: one two!?");
    expect(field.value).toBe("Say: one two!?");
  });

  it("writes nothing of a composition whose item was deleted", () => {
    const { board, binding, type, compose } = typingIn("ab");
    compose("start");
    type("に", 2);
    board.ydoc.getMap("items").delete("a");
    board.writes();
    binding.destroy();
    expect(board.writes()).toBe(0);
  });

  it("stops at the longest text, and says so", () => {
    const { field, type, mine, board } = typingIn("x".repeat(whiteboardMaxTextLength - 2));
    type("12345", 0);
    expect(mine.length).toBe(whiteboardMaxTextLength);
    expect(field.value).toBe(mine.toJSON());
    expect(board.controller.snapshot().notice).toBe(boardRefusals.textTooLong);
  });

  it("takes nothing more on a full board, however much is pasted", () => {
    const { field, type, mine, refuse } = typingIn("Hello world", { isFull: true });
    for (const pasted of ["big ", "x".repeat(whiteboardMaxTextLength + 1)]) {
      type(pasted, 6, 8);
      expect(mine.toJSON()).toBe("Hello world");
      expect(field.value).toBe("Hello world");
      expect(field.selectionStart).toBe(8);
      expect(refuse).toHaveBeenLastCalledWith(boardRefusals.tooLarge);
    }
    type("", 0, 6);
    expect(mine.toJSON()).toBe("world");
  });

  it("weighs what replaces a text by its bytes, not its letters", () => {
    const ydoc = filledBoard(boardCapacityBytes - 5_000, [
      sticky("a", 0, 0, { text: "a".repeat(whiteboardMaxTextLength) }),
    ]);
    const { field, type, mine, board } = typingIn("", { ydoc });
    type("語".repeat(whiteboardMaxTextLength), 0, whiteboardMaxTextLength);
    expect(mine.toJSON()).toBe("a".repeat(whiteboardMaxTextLength));
    expect(field.value).toBe(mine.toJSON());
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooLarge);
    type("b".repeat(whiteboardMaxTextLength), 0, whiteboardMaxTextLength);
    expect(mine.toJSON()).toBe("b".repeat(whiteboardMaxTextLength));
  });

  it("leaves the caret where it was when what was composed is refused", () => {
    const { field, type, compose, they, mine } = typingIn("ab cd", { isFull: true });
    compose("start");
    type("日本", 3);
    they((text) => text.insert(0, ">> "));
    compose("end");
    expect(mine.toJSON()).toBe(">> ab cd");
    expect(field.value).toBe(">> ab cd");
    expect(field.selectionStart).toBe(6);
  });

  it("shortens what was composed past the longest text, and says so", () => {
    const { type, compose, they, mine, board } = typingIn("x".repeat(whiteboardMaxTextLength - 2));
    compose("start");
    type("日本", 0);
    they((text) => text.insert(text.length, "!"));
    compose("end");
    expect(mine.length).toBe(whiteboardMaxTextLength);
    expect(mine.toJSON().startsWith("日本x")).toBe(true);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.textTooLong);
  });

  it.each([
    // The same first half, then the same second half.
    ["\u{1F600}", "\u{1F601}"],
    ["\u{1F600}", "\u{1FA00}"],
  ])("never cuts a character in two when %s is composed into %s", (before, after) => {
    const { type, compose, they, mine, theirs } = typingIn(`a${before}b`);
    compose("start");
    type(after, 1, 3);
    they((text) => text.delete(1, 2));
    compose("end");
    expect(mine.toJSON()).toBe(`a${after}b`);
    expect(theirs()).toBe(`a${after}b`);
  });

  it("follows undo, and lets the field go", () => {
    const { board, field, type, binding, they } = typingIn("one");
    type(" two", 3);
    board.controller.undo();
    expect(field.value).toBe("one");
    binding.destroy();
    they((text) => text.insert(0, "zero "));
    expect(field.value).toBe("one");
  });
});
