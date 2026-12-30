import { describe, expect, it, vi } from "vitest";
import {
  type BoardPagePerson,
  type BoardToNativeMessage,
  createBoardOutbox,
  encodeBoardMessage,
  type NativeToBoardMessage,
  readBoardToNative,
  readNativeToBoard,
} from "../src/lib/boardBridge.ts";

const assetId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const config = {
  canEdit: true,
  canComment: true,
  theme: "dark",
  insets: { bottom: 34, left: 0, right: 0 },
} as const;
const person: BoardPagePerson = {
  connectionId: "c1",
  userId: "u1",
  name: "Priya",
  board: { pointer: { x: 1, y: 2 }, itemIds: ["a"], drag: null, stroke: null },
};
const snapshot = (copy: number): NativeToBoardMessage => ({
  type: "snapshot",
  copy,
  update: "AAA=",
  config,
  place: null,
});
const update = (text: string): NativeToBoardMessage => ({ type: "update", update: text });

const target = { kind: "slides", docId: assetId, slideId: "s1" } as const;
const words = {
  title: "Pay plan",
  place: "Doc",
  label: "Doc, Pay plan",
  footer: { text: "Edited 2 hours ago", isNew: false },
};
const content = { ...words, body: { kind: "text", text: "Words" } } as const;

const toBoard: ReadonlyArray<NativeToBoardMessage> = [
  snapshot(1),
  { type: "snapshot", copy: 2, update: "AAA=", config, place: { x: -4, y: 2.5, zoom: 0.4 } },
  update("AAEC"),
  { type: "config", config },
  { type: "people", people: [person] },
  { type: "picture", assetId, dataUrl: "data:image/png;base64,AAAA" },
  { type: "picture", assetId, dataUrl: null },
  { type: "command", command: { kind: "look", look: "sketchy" } },
  { type: "command", command: { kind: "interrupt" } },
  { type: "command", command: { kind: "addCard", target } },
  { type: "command", command: { kind: "addPicture", picture: { assetId, width: 4, height: 3 } } },
  { type: "command", command: { kind: "showComment", commentId: assetId } },
  { type: "command", command: { kind: "showChanges" } },
  { type: "command", command: { kind: "flush", id: 1 } },
  {
    type: "changes",
    items: [
      { id: "a", kind: "added" },
      { id: "b", kind: "moved" },
    ],
  },
  { type: "changes", items: [] },
  {
    type: "cards",
    cards: [
      { target, card: { status: "locked" } },
      { target, card: { status: "ready", content } },
      { target, card: { status: "ready", content: { ...content, body: null, footer: null } } },
    ],
  },
  {
    type: "comments",
    comments: {
      pins: [{ id: assetId, number: 1, replies: 2 }],
      openId: assetId,
      draft: { x: 4, y: 2 },
    },
  },
];
const toNative: ReadonlyArray<BoardToNativeMessage> = [
  { type: "ready" },
  { type: "update", copy: 1, update: "AAEC" },
  { type: "cursor", cursor: person.board },
  { type: "cursor", cursor: null },
  {
    type: "status",
    status: { look: "clean", canEdit: true, isNewerFormat: false, level: "nearly-full" },
  },
  { type: "place", place: { x: 1, y: 2, zoom: 1 } },
  { type: "pictureRequest", assetId },
  { type: "error", reason: "render" },
  { type: "cardsShown", targets: [target] },
  { type: "openCard", target },
  { type: "addRequest", kind: "card" },
  { type: "commentPlaces", places: [{ id: assetId, label: "On a card", order: null }] },
  { type: "openComment", commentId: assetId },
  { type: "flushed", id: 1 },
  { type: "startComment", place: { itemId: "a" }, quote: "", label: "On a card" },
];

describe("the whiteboard's bridge", () => {
  it("carries every message whole, both ways", () => {
    for (const message of toBoard) {
      expect(readNativeToBoard(encodeBoardMessage(message))).toEqual(message);
    }
    for (const message of toNative) {
      expect(readBoardToNative(encodeBoardMessage(message))).toEqual(message);
    }
  });

  it("takes nothing of another version, nor anything not quite a message", () => {
    const badlyMade: ReadonlyArray<unknown> = [
      { v: 2, type: "ready" },
      { type: "ready" },
      { v: 1, type: "later" },
      { v: 1, type: "update", copy: 0, update: "AAEC" },
      { v: 1, type: "update", update: "AAEC" },
      { v: 1, type: "update", copy: 1, update: "<svg>" },
      { v: 1, type: "cursor", cursor: { pointer: { x: 1 } } },
      { v: 1, type: "status", status: { look: "neon", canEdit: true, level: "full" } },
      { v: 1, type: "place", place: { x: 0, y: 0, zoom: 0 } },
      { v: 1, type: "place", place: { x: null, y: 0, zoom: 1 } },
      { v: 1, type: "pictureRequest", assetId: "../secret" },
      { v: 1, type: "cardsShown", targets: [{ kind: "doc", docId: "../me" }] },
      { v: 1, type: "cardsShown", targets: Array.from({ length: 201 }, () => target) },
      { v: 1, type: "openCard", target: { kind: "whiteboard", docId: assetId } },
      { v: 1, type: "addRequest", kind: "file" },
      { v: 1, type: "commentPlaces", places: [{ id: "a", label: "", order: 0 }] },
      { v: 1, type: "flushed" },
      { v: 1, type: "flushed", id: "1" },
      { v: 1, type: "startComment", place: {}, quote: "", label: "" },
      { v: 1, type: "startComment", place: { x: 1, y: 1 }, quote: "a".repeat(401), label: "" },
      null,
      [],
      "ready",
    ];
    for (const message of badlyMade) {
      expect(readBoardToNative(JSON.stringify(message))).toBeUndefined();
    }
    expect(readBoardToNative("{")).toBeUndefined();
    for (const message of [
      { ...snapshot(1), v: 1, copy: "1" },
      { ...snapshot(1), v: 1, config: { ...config, insets: { bottom: -1, left: 0, right: 0 } } },
      { ...snapshot(1), v: 1, place: { x: 1 } },
      { v: 1, type: "people", people: [person, { ...person, board: {} }] },
      { v: 1, type: "picture", assetId, dataUrl: "https://elsewhere.example/a.png" },
      { v: 1, type: "command", command: { kind: "erase" } },
      { v: 1, type: "command", command: { kind: "flush" } },
      { v: 1, type: "command", command: { kind: "flush", id: -1 } },
      { v: 1, type: "command", command: { kind: "addCard", target: { kind: "doc" } } },
      { v: 1, type: "cards", cards: [{ target, card: { status: "ready" } }] },
      { v: 1, type: "cards", cards: [{ target, card: { status: "ready", content: words } }] },
      {
        v: 1,
        type: "cards",
        cards: [
          { target, card: { status: "ready", content: { ...words, body: { kind: "html" } } } },
        ],
      },
      { v: 1, type: "comments", comments: { pins: [{ id: "a" }], openId: null, draft: null } },
      { v: 1, type: "changes", items: [{ id: "a", kind: "removed" }] },
      { v: 1, type: "changes", items: [{ id: "", kind: "added" }] },
      { v: 1, type: "changes" },
    ]) {
      expect(readNativeToBoard(JSON.stringify(message))).toBeUndefined();
    }
  });
});

const setup = () => {
  const sent: Array<NativeToBoardMessage | undefined> = [];
  const outbox = createBoardOutbox((text) => sent.push(readNativeToBoard(text)));
  return { sent, outbox };
};

describe("the screen's outbox", () => {
  it("sends the latest copy, the edits since and who is here once the page is ready", () => {
    const { sent, outbox } = setup();
    outbox.send(snapshot(1));
    outbox.send(update("AAEC"));
    outbox.send(snapshot(2));
    outbox.send(update("AAED"));
    outbox.send({ type: "people", people: [person] });
    outbox.send({ type: "people", people: [] });
    outbox.send({ type: "changes", items: [] });
    outbox.send({ type: "changes", items: [{ id: "a", kind: "added" }] });
    outbox.send({ type: "config", config: { ...config, canEdit: false } });
    outbox.send({ type: "command", command: { kind: "showEverything" } });
    expect(sent).toEqual([]);
    outbox.ready();
    expect(sent).toEqual([
      { ...snapshot(2), config: { ...config, canEdit: false } },
      update("AAED"),
      { type: "people", people: [] },
      { type: "changes", items: [{ id: "a", kind: "added" }] },
    ]);
    outbox.ready();
    expect(sent).toHaveLength(4);
  });

  it("says when the page takes commands: once it is sent its copy, not before", () => {
    const [post, onCopySent] = [vi.fn<(text: string) => void>(), vi.fn<() => void>()];
    const outbox = createBoardOutbox(post, onCopySent);
    outbox.send(snapshot(1));
    expect([onCopySent.mock.calls.length, outbox.hasCopy()]).toEqual([0, false]);
    outbox.ready();
    expect([onCopySent.mock.calls.length, outbox.hasCopy()]).toEqual([1, true]);
    outbox.reset();
    expect(outbox.hasCopy()).toBe(false);
  });

  it("keeps the room's edits for a page that waits for its copy", () => {
    const { sent, outbox } = setup();
    outbox.send(snapshot(1));
    outbox.ready();
    outbox.reset();
    sent.length = 0;
    outbox.ready();
    outbox.send(update("AAEC"));
    expect(sent).toEqual([]);
    outbox.send(snapshot(1));
    expect(sent).toEqual([snapshot(1), update("AAEC")]);
  });
});
