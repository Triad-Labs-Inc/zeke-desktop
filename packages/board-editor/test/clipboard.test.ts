import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { whiteboardMaxTextLength } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { boardNotices } from "../src/boardController.ts";
import { boardRefusals } from "../src/boardEdits.ts";
import { decodeCopiedItems, encodeCopiedItems, plainTextOf } from "../src/clipboard.ts";
import { arrow, at, boardWith, itemOf, openBoard, pen, sticky } from "./helpers.ts";

const docId = "11111111-1111-4111-8111-111111111111";

const picture: NewWhiteboardItem = {
  id: "pic",
  type: "picture",
  box: [0, 200, 100, 100],
  assetId: "asset-1",
};

const everything = () =>
  boardWith([
    sticky("a", 0, 0, { text: "One" }),
    sticky("b", 300, 0, { text: "Two" }),
    arrow("both", "a", "b"),
    pen("line", [
      [0, 400],
      [50, 450],
    ]),
    picture,
  ]);

describe("copying and pasting", () => {
  it("brings items to another board, arrows and all, at the pointer", () => {
    const from = openBoard(everything());
    from.controller.select(["a", "b", "both", "line"]);
    const text = encodeCopiedItems(from.controller.copied()!);
    const to = openBoard(boardWith([]), { boardId: "other" });
    to.controller.pointerMove(at(500, 500));
    to.controller.pasteItems(decodeCopiedItems(text)!);
    expect(to.writes()).toBe(1);
    const [a, b, both, line] = to.items();
    expect(to.items()).toHaveLength(4);
    expect([a, b]).toMatchObject([{ text: "One" }, { text: "Two" }]);
    expect(both).toMatchObject({ from: { itemId: a!.id }, to: { itemId: b!.id } });
    expect(line).toMatchObject({ type: "pen", points: itemOf(from, "line", "pen").points });
    expect(a!.id).not.toBe("a");
    const bounds = to.controller.model.boundsOf()!;
    expect((bounds.left + bounds.right) / 2).toBeCloseTo(500, 0);
    expect((bounds.top + bounds.bottom) / 2).toBeCloseTo(500, 0);
    expect(to.controller.selected.size).toBe(4);
  });

  it("frees an arrow whose item did not come along, where it was drawn", () => {
    const from = openBoard(everything());
    from.controller.select(["both"]);
    const { end } = from.controller.model.curveOf(itemOf(from, "both", "arrow"));
    const [copied] = from.controller.copied()!.items;
    expect(copied).toMatchObject({ to: { at: end } });
    const to = openBoard(boardWith([]), { boardId: "other" });
    to.controller.pasteItems({ boardId: "board", items: [copied!] });
    expect(to.items()).toMatchObject([{ from: { itemId: null }, to: { itemId: null } }]);
  });

  it("pastes a picture on its own board only", () => {
    const from = openBoard(everything());
    from.controller.select(["pic", "a"]);
    const copied = from.controller.copied()!;
    from.controller.pasteItems(copied);
    expect(from.items().filter(({ type }) => type === "picture")).toHaveLength(2);
    const to = openBoard(boardWith([]), { boardId: "other" });
    to.controller.pasteItems(copied);
    expect(to.items().map(({ type }) => type)).toEqual(["sticky"]);
    expect(to.controller.snapshot().notice).toBe(boardNotices.pictureElsewhere);
  });

  it.each([
    "",
    "not json",
    "[]",
    "{}",
    '{"items":7}',
    '{"items":"%%%"}',
    `{"items":"${btoa("not a board")}"}`,
    JSON.stringify({ items: "A".repeat(3_000_000) }),
  ])("takes nothing from what no board wrote (%#)", (text) => {
    expect(decodeCopiedItems(text)).toBeNull();
  });

  it("takes only what reads as an item, and only its known parts", () => {
    // What a hand-made clipboard could hold: a board's bytes with anything in them.
    const ydoc = boardWith([sticky("ok", 0, 0), sticky("far", 0, 0), sticky("odd", 0, 0)]);
    const items = ydoc.getMap<Y.Map<unknown>>("items");
    items.get("ok")!.set("extra", "<script>");
    items.get("ok")!.set("color", "url(evil)");
    items.get("far")!.set("box", [1e300, 0, 10, 10]);
    items.get("odd")!.set("type", "card");
    items.get("odd")!.set("target", { kind: "doc", docId, title: "Secret" });
    const bytes = String.fromCharCode(...Y.encodeStateAsUpdate(ydoc));
    const copied = decodeCopiedItems(JSON.stringify({ boardId: 7, items: btoa(bytes) }))!;
    expect(copied.boardId).toBeNull();
    expect(copied.items.map(({ id }) => id).toSorted()).toEqual(["odd", "ok"]);
    const board = openBoard(boardWith([]));
    board.controller.pasteItems(copied);
    expect(board.items()).toHaveLength(2);
    const stored = JSON.stringify(board.ydoc.getMap("items").toJSON());
    for (const smuggled of ["script", "evil", "Secret"]) expect(stored).not.toContain(smuggled);
  });

  it("makes a sticky of short text, and standing text of long, cut at the limit", () => {
    const board = openBoard(boardWith([]));
    board.controller.pasteText("  Call\r\nthem  ");
    board.controller.pasteText("long words ".repeat(40));
    board.controller.pasteText("   ");
    expect(board.items()).toMatchObject([
      { type: "sticky", text: "Call\nthem" },
      { type: "text", fontSize: 18 },
    ]);
    expect(board.box(board.items()[1]!.id)![3]).toBeGreaterThan(18);
    board.controller.pasteText("x".repeat(whiteboardMaxTextLength + 5));
    expect(board.items().at(-1)).toMatchObject({ text: "x".repeat(whiteboardMaxTextLength) });
    expect(board.controller.snapshot().notice).toBe(boardRefusals.textTooLong);
  });

  it("gives other apps the words", () => {
    const { controller } = openBoard(everything());
    controller.selectAll();
    expect(plainTextOf(controller.copied()!.items)).toBe("One\n\nTwo");
  });
});
