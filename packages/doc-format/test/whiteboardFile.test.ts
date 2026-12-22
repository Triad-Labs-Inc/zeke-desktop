import type { StudioBoardBody, StudioBoardItem, StudioFrozenCard } from "@zeke/shared/studioBoards";
import { withoutFrozenCards } from "@zeke/shared/studioBoards";
import {
  whiteboardMaxCoordinate,
  whiteboardMaxItems,
  whiteboardMaxTextLength,
} from "@zeke/shared/whiteboard";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  readWhiteboardFromYDoc,
  setWhiteboardLook,
  styleWhiteboardItems,
  whiteboardItemText,
  whiteboardUndoScope,
  writeWhiteboardText,
} from "../src/whiteboard.ts";
import {
  checkStudioBoardBody,
  mergeStudioBoard,
  sameStudioBoard,
  stringifyStudioBoardFile,
  studioBoardFromYDoc,
  StudioBoardReader,
  studioBoardTexts,
  studioBoardToYDoc,
} from "../src/whiteboardFile.ts";
import { assetId, busyBoard, cardDocId, docOfBoard, everyItemBoard } from "./whiteboardFixtures.ts";

const declared = new Set([assetId]);
const everyItem = studioBoardFromYDoc(docOfBoard(everyItemBoard));

const fileOf = (body: StudioBoardBody) =>
  stringifyStudioBoardFile({
    schemaVersion: 1,
    kind: "whiteboard",
    docId: "board",
    title: "Plan",
    elements: [],
    assets: [{ assetId, libraryFileId: "file" }],
    charts: [],
    metadata: {},
    body,
  });

/** `body` written to a file, read and checked again. */
const reopened = (body: StudioBoardBody): StudioBoardBody => {
  const parsed: unknown = JSON.parse(fileOf(body));
  const checked = checkStudioBoardBody(Reflect.get(Object(parsed), "body"), declared);
  if (!checked.ok) throw new Error(checked.problem.message);
  return checked.body;
};

const withItem = (item: StudioBoardItem): StudioBoardBody => ({
  version: 1,
  look: "clean",
  items: [item],
});
const sticky = { id: "a", type: "sticky", order: "V", box: [0, 0, 160, 160], color: "yellow" };
const problemOf = (body: unknown) => {
  const checked = checkStudioBoardBody(body, declared);
  return checked.ok ? null : checked.problem.code;
};

const frozen: StudioFrozenCard = {
  copiedAt: "2026-12-22T09:30:00.000Z",
  title: "Week-one retention",
  place: "Sheet",
  body: { kind: "text", text: "31% still here on day seven" },
};

const itemIn = (body: StudioBoardBody, id: string) => body.items.find((item) => item.id === id);

describe("a whiteboard's file", () => {
  it("gives back a board with every type of item exactly", () => {
    const opened = studioBoardToYDoc(reopened(everyItem));
    expect(readWhiteboardFromYDoc(opened)).toEqual(everyItemBoard);
    expect(studioBoardFromYDoc(opened)).toEqual(everyItem);
  });

  it("gives back a busy board exactly", () => {
    const board = busyBoard(500);
    expect(
      readWhiteboardFromYDoc(studioBoardToYDoc(reopened(studioBoardFromYDoc(docOfBoard(board))))),
    ).toEqual(board);
  });

  it("keeps what only a newer app knows", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const items = ydoc.getMap<Y.Map<unknown>>("items");
    items.get("sticky")!.set("tilt", { degrees: 4 });
    items.get("sticky")!.set("caption", new Y.Text("by Maya"));
    ydoc.getMap("whiteboard").set("grid", "lines");
    const timer = new Y.Map<unknown>();
    items.set("timer", timer);
    timer.set("type", "timer");
    timer.set("laps", Y.Array.from([1, 2]));
    timer.set("face", new Uint8Array([1, 2, 3]));
    timer.set("points", "seven");
    timer.set("label", { $text: "not a Y.Text" });
    const nested = new Y.Map<unknown>();
    timer.set("hands", nested);
    nested.set("minute", new Y.Text("12"));

    const again = studioBoardToYDoc(reopened(studioBoardFromYDoc(ydoc)));
    const held = again.getMap<Y.Map<unknown>>("items").get("timer")!;
    expect(held.get("laps")).toBeInstanceOf(Y.Array);
    expect(held.get("face")).toEqual(new Uint8Array([1, 2, 3]));
    expect(held.get("points")).toBe("seven");
    expect(held.get("label")).toEqual({ $text: "not a Y.Text" });
    const hands = held.get("hands");
    expect(hands instanceof Y.Map && hands.get("minute")).toBeInstanceOf(Y.Text);
    expect(studioBoardFromYDoc(again)).toEqual(studioBoardFromYDoc(ydoc));
    expect(again.getMap("whiteboard").get("grid")).toBe("lines");
  });

  it("marks a board of a newer format, so it opens read-only, and keeps the version", () => {
    const newer = reopened({ ...withItem({ id: "a", type: "sticky", text: 7 }), version: 2 });
    const ydoc = studioBoardToYDoc(newer);
    expect(ydoc.getMap("whiteboard").get("formatVersion.2")).toBe(true);
    expect(studioBoardFromYDoc(ydoc)).toEqual(newer);
  });

  it("changes one line for a small edit", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const before = fileOf(studioBoardFromYDoc(ydoc)).split("\n");
    moveWhiteboardItems(ydoc, ["sticky"], 40, 0);
    const after = fileOf(studioBoardFromYDoc(ydoc)).split("\n");
    expect(after).toHaveLength(before.length);
    const changed = after.filter((line, index) => line !== before[index]);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain('"id":"sticky"');
  });

  it("reads again only the items that changed", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const reader = new StudioBoardReader(ydoc);
    const first = reader.body();
    whiteboardItemText(ydoc, "sticky")!.insert(0, "Now: ");
    deleteWhiteboardItems(ydoc, ["frame"]);
    const [added] = addWhiteboardItems(ydoc, [
      { type: "sticky", box: [0, 0, 160, 160], color: "pink", text: "New" },
    ])!;
    const second = reader.body();
    expect(second).toEqual(studioBoardFromYDoc(ydoc));
    expect(itemIn(second, "shape")).toBe(itemIn(first, "shape"));
    expect(itemIn(second, "sticky")?.["text"]).toBe("Now: Ship it");
    expect(itemIn(second, "frame")).toBeUndefined();
    expect(itemIn(second, added!)?.["text"]).toBe("New");
    expect(sameStudioBoard(first, second)).toBe(false);
  });

  it("finds a board's words back to front, and nothing a card shows", () => {
    const words = studioBoardTexts({
      ...everyItem,
      items: everyItem.items.map((item) => (item.id === "card" ? { ...item, frozen } : item)),
    });
    expect(words).toEqual(["Launch", "Ship it", "Plan", "Ready?"]);
  });
});

describe("a file from anyone", () => {
  it.each<[string, unknown, string]>([
    ["nothing", null, "invalid_payload"],
    ["a list", [], "invalid_payload"],
    ["no version", { look: "clean", items: [] }, "invalid_payload"],
    ["a half version", { version: 1.5, look: "clean", items: [] }, "invalid_payload"],
    ["no items", { version: 1, look: "clean" }, "invalid_payload"],
    ["an item that is text", { version: 1, look: "clean", items: ["a"] }, "invalid_payload"],
    [
      "two items with one id",
      { version: 1, look: "clean", items: [sticky, sticky] },
      "invalid_payload",
    ],
    ["an id that is a prototype's", withItem({ ...sticky, id: "__proto__" }), "invalid_payload"],
    ["a format marker", { ...withItem(sticky), "formatVersion.9": true }, "invalid_payload"],
    [
      "a place too far away",
      withItem({ ...sticky, box: [whiteboardMaxCoordinate + 1, 0, 1, 1] }),
      "limit_exceeded",
    ],
    ["a size below nothing", withItem({ ...sticky, box: [0, 0, -1, 1] }), "limit_exceeded"],
    ["an endless number", withItem({ ...sticky, box: [Infinity, 0, 1, 1] }), "invalid_payload"],
    [
      "too long a text",
      withItem({ ...sticky, text: "a".repeat(whiteboardMaxTextLength + 1) }),
      "limit_exceeded",
    ],
    ["half a character", withItem({ ...sticky, text: "\ud83d" }), "invalid_payload"],
    ["an order nothing sorts by", withItem({ ...sticky, order: "a b" }), "invalid_payload"],
    [
      "points that are not base64",
      withItem({ ...sticky, type: "pen", points: "%%%" }),
      "invalid_payload",
    ],
    [
      "too many points",
      withItem({ ...sticky, type: "pen", points: btoa("\0".repeat(6 * 2_001)) }),
      "limit_exceeded",
    ],
    ["a font of any size", withItem({ ...sticky, type: "text", fontSize: 9e9 }), "limit_exceeded"],
    [
      "a picture of no one's",
      withItem({ ...sticky, type: "picture", assetId: "elsewhere" }),
      "unauthorized_asset",
    ],
    [
      "a picture at an address",
      withItem({ ...sticky, type: "picture", assetId: "https://example.com/a.png" }),
      "unauthorized_asset",
    ],
    [
      "a card of nothing",
      withItem({ ...sticky, type: "card", target: { kind: "doc", docId: "x" } }),
      "invalid_payload",
    ],
    [
      "copied content that does not read",
      withItem({ ...sticky, type: "card", frozen: { ...frozen, copiedAt: "yesterday" } }),
      "invalid_payload",
    ],
    [
      "a copied picture of no one's",
      withItem({
        ...sticky,
        type: "card",
        frozen: { ...frozen, body: { kind: "picture", assetId: "x", width: 1, height: 1 } },
      }),
      "unauthorized_asset",
    ],
    [
      "bytes that are none",
      withItem({ id: "a", type: "timer", face: { $bytes: 4 } }),
      "invalid_payload",
    ],
  ])("refuses %s", (_name, body, code) => {
    expect(problemOf(body)).toBe(code);
  });

  it("refuses unsafe keys at any depth", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const text = `{"version":1,"look":"clean","items":[{"id":"a","type":"timer","x":[{"${key}":{"polluted":true}}]}]}`;
      expect(problemOf(JSON.parse(text))).toBe("invalid_payload");
    }
    expect(Reflect.get({}, "polluted")).toBeUndefined();
  });

  it("refuses more items than a board shows, and values nested without end", () => {
    const items = Array.from({ length: whiteboardMaxItems + 1 }, (_, index) => ({
      ...sticky,
      id: `i${index}`,
    }));
    expect(problemOf({ version: 1, look: "clean", items })).toBe("limit_exceeded");
    let deep: unknown = 1;
    for (let index = 0; index < 100; index += 1) deep = [deep];
    expect(problemOf(withItem({ id: "a", type: "timer", deep }))).toBe("limit_exceeded");
  });
});

const open = () => {
  const ydoc = docOfBoard(everyItemBoard);
  return { ydoc, base: studioBoardFromYDoc(ydoc) };
};

const changed = (base: StudioBoardBody, edit: (ydoc: Y.Doc) => void): StudioBoardBody => {
  const ydoc = studioBoardToYDoc(base);
  edit(ydoc);
  return studioBoardFromYDoc(ydoc);
};

const itemOf = (ydoc: Y.Doc, id: string) =>
  readWhiteboardFromYDoc(ydoc).items.find((item) => item.id === id);

it("makes an unchanged board the file, touching nothing that is the same", () => {
  const { ydoc, base } = open();
  const theirs = changed(base, (other) => {
    moveWhiteboardItems(other, ["sticky"], 100, 0);
    deleteWhiteboardItems(other, ["shape"]);
    setWhiteboardLook(other, "clean");
    addWhiteboardItems(other, [{ type: "sticky", box: [0, 0, 9, 9], color: "blue", text: "!" }]);
  });
  const items = ydoc.getMap<Y.Map<unknown>>("items");
  const [frame, stickyMap, stickyText] = [
    items.get("frame"),
    items.get("sticky"),
    whiteboardItemText(ydoc, "sticky"),
  ];
  const touched = new Set<unknown>();
  items.observeDeep((events) => {
    for (const { path, target } of events) if (target !== items) touched.add(path[0]);
  });
  mergeStudioBoard(ydoc, base, theirs, outside);
  expect(sameStudioBoard(studioBoardFromYDoc(ydoc), theirs)).toBe(true);
  // The arrow to the deleted shape let go of it.
  expect(touched).toEqual(new Set(["sticky", "arrow"]));
  expect(items.get("frame")).toBe(frame);
  expect(items.get("sticky")).toBe(stickyMap);
  expect(whiteboardItemText(ydoc, "sticky")).toBe(stickyText);
});

const outside = Symbol("outside");

describe("a change made to the file elsewhere", () => {
  it("keeps both people's changes to one item", () => {
    const { ydoc, base } = open();
    const theirs = changed(base, (other) =>
      styleWhiteboardItems(other, ["sticky"], { color: "pink" }),
    );
    moveWhiteboardItems(ydoc, ["sticky"], 100, 0);
    mergeStudioBoard(ydoc, base, theirs, outside);
    expect(itemOf(ydoc, "sticky")).toMatchObject({ box: [120, 20, 160, 160], color: "pink" });
  });

  it("leaves a property changed on both sides as it is here", () => {
    const { ydoc, base } = open();
    const theirs = changed(base, (other) => moveWhiteboardItems(other, ["sticky"], -500, 0));
    moveWhiteboardItems(ydoc, ["sticky"], 100, 0);
    mergeStudioBoard(ydoc, base, theirs, outside);
    expect(itemOf(ydoc, "sticky")).toMatchObject({ box: [120, 20, 160, 160] });
  });

  it("makes the same change to a text once when both made it", () => {
    const { ydoc, base } = open();
    const number = (board: Y.Doc) =>
      writeWhiteboardText(whiteboardItemText(board, "sticky")!, "1. Ship it");
    const theirs = changed(base, number);
    number(ydoc);
    mergeStudioBoard(ydoc, base, theirs, outside);
    expect(itemOf(ydoc, "sticky")).toMatchObject({ text: "1. Ship it" });
  });

  it("keeps both people's typing in one text", () => {
    const { ydoc, base } = open();
    const theirs = changed(base, (other) =>
      writeWhiteboardText(whiteboardItemText(other, "sticky")!, "Please: Ship it"),
    );
    whiteboardItemText(ydoc, "sticky")!.insert(7, " today");
    mergeStudioBoard(ydoc, base, theirs, outside);
    expect(itemOf(ydoc, "sticky")).toMatchObject({ text: "Please: Ship it today" });
  });

  it("does not bring back what was deleted here, nor delete what was changed here", () => {
    const { ydoc, base } = open();
    const theirs = changed(base, (other) => {
      moveWhiteboardItems(other, ["shape"], 50, 0);
      deleteWhiteboardItems(other, ["sticky", "text"]);
    });
    deleteWhiteboardItems(ydoc, ["shape"]);
    whiteboardItemText(ydoc, "sticky")!.insert(0, "Still typing. ");
    mergeStudioBoard(ydoc, base, theirs, outside);
    expect(itemOf(ydoc, "shape")).toBeUndefined();
    expect(itemOf(ydoc, "text")).toBeUndefined();
    expect(itemOf(ydoc, "sticky")).toMatchObject({ text: "Still typing. Ship it" });
  });

  it("takes on a newer app's format, and lets go of it once an earlier state is put back", () => {
    const { ydoc, base } = open();
    const newer = { ...base, version: 3 };
    mergeStudioBoard(ydoc, base, newer, outside);
    expect(studioBoardFromYDoc(ydoc).version).toBe(3);
    mergeStudioBoard(ydoc, newer, base, outside);
    expect(sameStudioBoard(studioBoardFromYDoc(ydoc), base)).toBe(true);
  });

  it("keeps the format of the file when an older one is put back that is still a newer app's", () => {
    const { ydoc, base } = open();
    const [third, second] = [
      { ...base, version: 3 },
      { ...base, version: 2 },
    ];
    mergeStudioBoard(ydoc, base, third, outside);
    mergeStudioBoard(ydoc, third, second, outside);
    expect(sameStudioBoard(studioBoardFromYDoc(ydoc), second)).toBe(true);
  });

  it("is not this person's to undo, and leaves what is", () => {
    const { ydoc, base } = open();
    const undo = new Y.UndoManager(whiteboardUndoScope(ydoc), { trackedOrigins: new Set(["me"]) });
    moveWhiteboardItems(ydoc, ["sticky"], 100, 0, "me");
    const theirs = changed(base, (other) => moveWhiteboardItems(other, ["shape"], 50, 0));
    mergeStudioBoard(ydoc, base, theirs, outside);
    expect(undo.undoStack).toHaveLength(1);
    undo.undo();
    expect(sameStudioBoard(studioBoardFromYDoc(ydoc), theirs)).toBe(true);
  });
});

const card = (item: Record<string, unknown>) => ({
  id: "c",
  type: "card",
  order: "V",
  box: [0, 0, 300, 146],
  target: { kind: "doc", docId: cardDocId },
  ...item,
});

describe("a card's copied content", () => {
  it("stays through the canvas's own document", () => {
    const board = withItem(card({ frozen }));
    const ydoc = studioBoardToYDoc(reopened(board));
    moveWhiteboardItems(ydoc, ["c"], 10, 10);
    expect(studioBoardFromYDoc(ydoc).items[0]).toMatchObject({ frozen, box: [10, 10, 300, 146] });
  });

  it("is gone from every item, whatever its type, with nothing else changed", () => {
    const secret = "SECRET";
    const hidden = { ...frozen, title: secret, body: { kind: "text", text: secret } };
    const board: StudioBoardBody = {
      ...everyItem,
      items: [
        ...everyItem.items,
        card({
          frozen: hidden,
          target: { kind: "doc", docId: cardDocId, title: secret },
        }),
        { id: "newer", type: "wall", frozen: hidden, colour: "red" },
        card({ id: "newer-content", frozen: { body: { kind: "video", still: secret } } }),
      ],
    };
    const bare = withoutFrozenCards(board);
    expect(JSON.stringify(board)).toContain(secret);
    expect(JSON.stringify(bare)).not.toContain(secret);
    expect(JSON.stringify(bare)).not.toContain("frozen");
    expect(bare).toEqual({
      ...everyItem,
      items: [
        ...everyItem.items,
        card({}),
        { id: "newer", type: "wall", colour: "red" },
        card({ id: "newer-content" }),
      ],
    });
  });
});
