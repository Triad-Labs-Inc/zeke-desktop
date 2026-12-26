import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { WhiteboardMessageCard } from "../src/WhiteboardCards.ts";
import { readWhiteboardCardTarget, whiteboardCardPartMaxLength } from "../src/whiteboard.ts";

/** Where a whiteboard's card points, and the card a message is answered with. */

const docId = "aaaaaaaa-1111-4111-8111-111111111111";
const channelId = "bbbbbbbb-2222-4222-8222-222222222222";
const messageId = "cccccccc-3333-4333-8333-333333333333";

/** Content a private copy may keep beside a target. */
const frozen = { title: "Secret plan", excerpt: "Frozen words", copiedAt: 1, cells: { A1: "9" } };

describe("readWhiteboardCardTarget", () => {
  it.each([
    { kind: "doc", docId },
    { kind: "slides", docId },
    { kind: "slides", docId, slideId: "slide-1" },
    { kind: "sheets", docId },
    { kind: "sheets", docId, sheetId: "s1", range: "B2:D9", chartId: "c.1" },
    { kind: "sheets", docId, chartId: "c.1" },
    { kind: "message", channelId, messageId },
  ])("reads $kind with only the fields it has: %o", (target) => {
    expect(readWhiteboardCardTarget(target)).toEqual(target);
    expect(readWhiteboardCardTarget({ ...target, ...frozen })).toEqual(target);
  });

  it("leaves out a field of another kind", () => {
    const everything = { docId, channelId, messageId, slideId: "s", sheetId: "t", chartId: "c" };
    expect(readWhiteboardCardTarget({ ...everything, kind: "doc" })).toEqual({
      kind: "doc",
      docId,
    });
    expect(readWhiteboardCardTarget({ ...everything, kind: "slides" })).toEqual({
      kind: "slides",
      docId,
      slideId: "s",
    });
    expect(readWhiteboardCardTarget({ ...everything, kind: "message" })).toEqual({
      kind: "message",
      channelId,
      messageId,
    });
  });

  it("shows the whole document for a part that does not read, or a range of no sheet", () => {
    const tooLong = "s".repeat(whiteboardCardPartMaxLength + 1);
    for (const slideId of ["", "a b", tooLong, 7, null, { frozen }]) {
      expect(readWhiteboardCardTarget({ kind: "slides", docId, slideId })).toEqual({
        kind: "slides",
        docId,
      });
    }
    expect(
      readWhiteboardCardTarget({ kind: "sheets", docId, sheetId: "a b", range: "B2" }),
    ).toEqual({ kind: "sheets", docId });
    expect(readWhiteboardCardTarget({ kind: "sheets", docId, range: "B2" })).toEqual({
      kind: "sheets",
      docId,
    });
  });

  it.each([
    [null],
    ["doc"],
    [[{ kind: "doc", docId }]],
    [{ docId }],
    [{ kind: "url", docId }],
    [{ kind: "whiteboard", docId }],
    [{ kind: "doc", docId: "not an id" }],
    [{ kind: "slides", slideId: "s1" }],
    [{ kind: "sheets", docId: 7 }],
    [{ kind: "message", channelId }],
    [{ kind: "message", channelId: "general", messageId }],
  ])("answers null for %o", (value) => {
    expect(readWhiteboardCardTarget(value)).toBeNull();
  });
});

const isCard = (value: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(WhiteboardMessageCard)(value));

describe("a message's card", () => {
  const card = {
    _tag: "WhiteboardMessageCard",
    channelId,
    channelKind: "channel",
    channelName: "general",
    messageId,
    parentMessageId: null,
    author: null,
    slackAuthor: null,
    excerpt: "Hello",
    excerptCut: false,
    fileCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    editedAt: null,
  };

  it("names its channel by an id, nothing else", () => {
    expect(isCard(card)).toBe(true);
    expect(isCard({ ...card, channelId: "general" })).toBe(false);
  });
});
