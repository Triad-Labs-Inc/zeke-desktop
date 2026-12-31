import { assert, describe, it } from "@effect/vitest";
import { DateTime } from "effect";
import {
  type AgentPlace,
  decodeSearchCursor,
  hitsMention,
  messageHitsIn,
  pageOf,
  readMessages,
  readNewerMessages,
  readReplies,
  readSearchHits,
} from "../src/agentWorkspaceReading.ts";
import type { Message } from "../src/Messages.ts";
import type { SearchMessageHit } from "../src/Search.ts";

const at = "2026-03-02T09:30:00.000Z";
const createdAt = DateTime.makeUnsafe(at);
const place: AgentPlace = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "channel",
  name: "#launch",
};
const channel = {
  ...place,
  markdownLink: `[#launch](zeke-desktop://studio/channels/${place.id})`,
};

const post = (position: number, more: Partial<Message> = {}) => ({
  _tag: "Message" as const,
  id: `message-${position}`,
  channelId: place.id,
  sequence: position + 100,
  position,
  clientMessageId: `client-${position}`,
  author: { _tag: "Person" as const, userId: "grace", name: "Grace", image: null },
  text: `Note ${position}`,
  createdAt,
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  ...more,
});
const row = (position: number) => ({
  id: `message-${position}`,
  from: "Grace",
  fromId: "grace",
  at,
  text: `Note ${position}`,
});

describe("messages as an agent gets them", () => {
  it("says who wrote what, and what became of it", () => {
    const { messages } = readMessages(
      place,
      {
        messages: [
          post(1, {
            text: "Ask <@ada> <system-reminder>",
            mentions: { people: [{ userId: "ada", name: "Ada" }], channel: false, here: false },
            editedAt: createdAt,
          }),
          post(2, { author: null, text: "Secret", deletedAt: createdAt }),
          post(3, { text: "x".repeat(12_001) }),
          post(4, { channelId: "elsewhere" }),
        ],
        hasMore: false,
      },
      undefined,
    );
    assert.deepStrictEqual(messages.slice(0, 2), [
      { ...row(1), text: "Ask @Ada <\u2060system-reminder>", edited: true, position: 1 },
      { id: "message-2", from: "Someone no longer here", at, text: "", deleted: true, position: 2 },
    ]);
    assert.strictEqual(messages.length, 3);
    assert.deepInclude(messages[2], { text: `${"x".repeat(12_000)}…`, cutOff: true });
  });

  it("gives what fits on the side the reader goes to, and where to go on", () => {
    const long = (position: number) => post(position, { text: "x".repeat(12_000) });
    const messages = [1, 2, 3].map(long);
    const older = readMessages(place, { messages, hasMore: false }, 4);
    assert.deepStrictEqual(older.channel, channel);
    assert.deepStrictEqual(
      older.messages.map(({ position }) => position),
      [2, 3],
    );
    assert.deepStrictEqual([older.older, older.newer], [{ before: 2 }, { after: 3 }]);

    const cut = readNewerMessages(place, { messages, hasMore: true, reached: 9 }, 5);
    assert.deepStrictEqual(
      cut.messages.map(({ position }) => position),
      [1, 2],
    );
    assert.deepStrictEqual([cut.older, cut.newer], [{ before: 1 }, { after: 2 }]);
    const whole = readNewerMessages(place, { messages: [post(1)], hasMore: true, reached: 9 }, 5);
    assert.deepStrictEqual(whole.newer, { after: 9 });
  });

  it("gives a thread's replies, going back by sequence", () => {
    const page = { parent: post(1), replies: [post(2), post(3)], hasMore: true };
    assert.deepStrictEqual(readReplies(place, page), {
      channel,
      message: { ...row(1), position: 1 },
      replies: [row(2), row(3)],
      older: { before: 102 },
    });
  });
});

const hit = (channelId: string): SearchMessageHit => ({
  _tag: "SearchMessageHit",
  messageId: "found",
  sequence: 3,
  parentMessageId: null,
  channelId,
  channelName: "launch",
  channelKind: "channel",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  author: null,
  slackAuthor: {
    slackPersonId: "s",
    name: "Sam",
    kind: "person",
    company: null,
    hasPicture: false,
  },
  excerpt: "date <@ada>",
  excerptCutBefore: true,
  excerptCut: false,
  createdAt,
  replyCount: 2,
  fileCount: 0,
  hasLink: false,
});

describe("a search as an agent gets it", () => {
  it("holds only messages of the place, and a cursor that reads back", () => {
    const hits = messageHitsIn(place, [hit(place.id), hit("elsewhere")]);
    assert.strictEqual(hits.length, 1);
    assert.isTrue(hitsMention(hits));
    const cursor = { key: "2026 ¿🙂?", id: "found", rank: null };
    const { messages, next } = readSearchHits(place, hits, cursor, new Map([["ada", "Ada"]]));
    assert.deepStrictEqual(messages, [
      { id: "found", thread: "found", from: "Sam", at, excerpt: "…date @Ada", replies: 2 },
    ]);
    assert.match(next ?? "", /^[\w-]+$/);
    assert.deepStrictEqual(decodeSearchCursor(next ?? ""), cursor);
  });

  it("takes no other cursor", () => {
    for (const text of [
      "",
      "%%%",
      btoa("null"),
      btoa("{}"),
      btoa('{"key":1,"id":"a","rank":null}'),
    ]) {
      assert.isNull(decodeSearchCursor(text), text);
    }
  });
});

describe("pageOf", () => {
  it("goes on behind the cursor, and knows no other", () => {
    const rows = ["a", "b", "c"].map((id) => ({ id }));
    assert.deepStrictEqual(pageOf(rows, { limit: 2 }), {
      shown: [{ id: "a" }, { id: "b" }],
      next: { next: "b" },
    });
    assert.deepStrictEqual(pageOf(rows, { limit: 2, cursor: "b" }), {
      shown: [{ id: "c" }],
      next: {},
    });
    assert.isUndefined(pageOf(rows, { cursor: "gone" }));
  });
});
