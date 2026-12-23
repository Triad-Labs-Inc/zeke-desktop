import {
  WhiteboardCardList,
  whiteboardCardsMaxTargets,
  whiteboardCardsPath,
  WhiteboardCardState,
  whiteboardCardStatePath,
} from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { apiPaths } from "../src/lib/apiClient.ts";
import {
  type BoardCardSource,
  boardCardsMaxTargets,
  readBoardCards,
  readBoardCardState,
} from "../src/lib/boardCardWire.ts";
import { cardsPerRequest } from "@zeke/board-editor/cardContents";

const id = "10000000-0000-4000-8000-000000000001";
const other = "20000000-0000-4000-8000-000000000002";
const doc = {
  _tag: "WhiteboardDocCard",
  kind: "doc",
  docId: id,
  title: "Plan",
  editedAt: "2026-12-01T10:00:00.000Z",
  preview: "Words",
};
const message = {
  _tag: "WhiteboardMessageCard",
  channelId: id,
  channelKind: "channel",
  channelName: "support",
  messageId: other,
  parentMessageId: null,
  author: { _tag: "Person", userId: "u", name: "Priya", image: null },
  slackAuthor: null,
  excerpt: "Hello",
  excerptCut: false,
  fileCount: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
  editedAt: null,
};
const sources: ReadonlyArray<BoardCardSource> = [
  { kind: "doc", docId: id },
  { kind: "message", channelId: id, messageId: other },
  { kind: "sheets", docId: other },
];
const list = (cards: ReadonlyArray<unknown>) => ({ _tag: "WhiteboardCardList", cards });

describe("the server's answers about a whiteboard's cards", () => {
  it("are read as the server writes them, from its own routes", () => {
    const body = list([doc, message, { _tag: "WhiteboardCardLocked" }]);
    expect(() => Schema.decodeUnknownSync(WhiteboardCardList)(body)).not.toThrow();
    expect(readBoardCards(sources)(body)).toMatchObject([
      { title: "Plan" },
      { author: { name: "Priya" } },
      { _tag: "WhiteboardCardLocked" },
    ]);
    const state = {
      _tag: "WhiteboardCardState",
      kind: "slides",
      docId: id,
      formatVersion: 1,
      snapshot: null,
    };
    expect(() => Schema.decodeUnknownSync(WhiteboardCardState)(state)).not.toThrow();
    expect(readBoardCardState(state)).toMatchObject({ kind: "slides", snapshot: null });
    expect(apiPaths.whiteboardCards("w")).toBe(whiteboardCardsPath("w"));
    expect(apiPaths.whiteboardCardState("w", "slides", id)).toBe(
      whiteboardCardStatePath("w", "slides", id),
    );
    expect([boardCardsMaxTargets, cardsPerRequest]).toEqual([
      whiteboardCardsMaxTargets,
      whiteboardCardsMaxTargets,
    ]);
  });

  it("are dropped whole when one is about something else, or of another shape", () => {
    const read = readBoardCards(sources.slice(0, 1));
    expect(read(list([{ ...doc, docId: other }]))).toBeUndefined();
    expect(read(list([{ ...doc, kind: "sheets" }]))).toBeUndefined();
    expect(read(list([]))).toBeUndefined();
    expect(read(list([doc, doc]))).toBeUndefined();
    expect(read(list([{ ...doc, title: 4 }]))).toBeUndefined();
    expect(read({ cards: [doc] })).toBeUndefined();
  });

  it("never bring a deck's text, which would hold its speaker notes", () => {
    const deck = { ...doc, kind: "slides", preview: "Say nothing of Lisbon" };
    expect(readBoardCards([{ kind: "slides", docId: id }])(list([deck]))).toMatchObject([
      { preview: null },
    ]);
  });
});
