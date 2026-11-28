import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  channelMessagesPath,
  Message,
  MessagePage,
  messagePageMaxLimit,
  messagePageSize,
  messagesAfterPath,
  messagesBeforePath,
  MessageSent,
  MessageText,
  SendMessageRequest,
} from "../src/index.ts";

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const messageId = "0e1d2c3b-4a59-4687-9a6b-5c4d3e2f1a0b";
const clientMessageId = "7b6a5948-3726-4154-8a3b-2c1d0e9f8a7b";

describe("MessageText", () => {
  const decode = Schema.decodeUnknownEffect(MessageText);

  it.effect("keeps the text exactly as sent", () =>
    Effect.gen(function* () {
      for (const text of ["  hi  ", "# Title\n\n> quote\n", "😀", "x".repeat(10_000)]) {
        assert.strictEqual(yield* decode(text), text);
      }
    }),
  );

  it.effect("refuses an empty, whitespace-only, too long or unstorable text", () =>
    Effect.gen(function* () {
      for (const text of ["", "   ", "\n", "x".repeat(10_001), "a\u0000b", "a\ud800b", 42, null]) {
        yield* fails(decode(text));
      }
    }),
  );
});

describe("SendMessageRequest", () => {
  it.effect("needs a UUID clientMessageId and a valid text", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(SendMessageRequest);
      assert.deepStrictEqual(yield* decode({ clientMessageId, text: " hi " }), {
        clientMessageId,
        text: " hi ",
      });
      yield* fails(decode({ clientMessageId: "not-a-uuid", text: "hi" }));
      yield* fails(decode({ text: "hi" }));
      yield* fails(decode({ clientMessageId }));
      yield* fails(decode({ clientMessageId, text: "" }));
    }),
  );
});

describe("the message paths", () => {
  const base = `/api/workspaces/${workspaceId}/channels/${channelId}/messages`;

  it("name the messages of one channel", () => {
    assert.strictEqual(channelMessagesPath(workspaceId, channelId), base);
    assert.strictEqual(
      channelMessagesPath("a/b", "c?d"),
      "/api/workspaces/a%2Fb/channels/c%3Fd/messages",
    );
  });

  it("build the page queries, leaving out what is not given", () => {
    assert.strictEqual(messagesBeforePath(workspaceId, channelId), base);
    assert.strictEqual(
      messagesBeforePath(workspaceId, channelId, { before: 51 }),
      `${base}?before=51`,
    );
    assert.strictEqual(
      messagesBeforePath(workspaceId, channelId, { before: 51, limit: 20 }),
      `${base}?before=51&limit=20`,
    );
    assert.strictEqual(
      messagesBeforePath(workspaceId, channelId, { limit: 20 }),
      `${base}?limit=20`,
    );
    assert.strictEqual(messagesAfterPath(workspaceId, channelId, { after: 0 }), `${base}?after=0`);
    assert.strictEqual(
      messagesAfterPath(workspaceId, channelId, { after: 7, limit: 100 }),
      `${base}?after=7&limit=100`,
    );
  });

  it("have a default page size within the maximum", () => {
    assert.strictEqual(messagePageSize, 50);
    assert.strictEqual(messagePageMaxLimit, 100);
  });
});

const encodedMessage = {
  _tag: "Message",
  id: messageId,
  channelId,
  sequence: 1,
  clientMessageId,
  author: { _tag: "Person", userId: "u1", name: "Ada", image: null },
  text: "  hello  ",
  createdAt: "2026-11-27T10:00:00.000Z",
  event: null,
} as const;

/** A conversation's history line: Ada added Linus, and shared the history. */
const encodedHistoryLine = {
  ...encodedMessage,
  sequence: 3,
  text: "",
  event: { _tag: "PeopleAdded", people: [{ userId: "u2", name: "Linus" }], sharedHistory: true },
} as const;

describe("Message, MessagePage and MessageSent", () => {
  it.effect("decode the encoded form and encode it back unchanged", () =>
    Effect.gen(function* () {
      const page = {
        _tag: "MessagePage",
        messages: [
          encodedMessage,
          { ...encodedMessage, sequence: 2, author: null },
          encodedHistoryLine,
        ],
        latestSequence: 3,
        hasMore: false,
      } as const;
      const decoded = yield* Schema.decodeEffect(MessagePage)(page);
      assert.isNull(decoded.messages[1]?.author);
      assert.deepStrictEqual(yield* Schema.encodeEffect(MessagePage)(decoded), page);

      const sent = { _tag: "MessageSent", message: encodedMessage, latestSequence: 5 } as const;
      const decodedSent = yield* Schema.decodeEffect(MessageSent)(sent);
      assert.deepStrictEqual(yield* Schema.encodeEffect(MessageSent)(decodedSent), sent);

      const empty = { _tag: "MessagePage", messages: [], latestSequence: 0, hasMore: false };
      yield* Schema.decodeUnknownEffect(MessagePage)(empty);
    }),
  );

  it.effect("refuse a bad sequence or author, and read a stored text whatever its shape", () =>
    Effect.gen(function* () {
      const decodeMessage = Schema.decodeUnknownEffect(Message);
      yield* fails(decodeMessage({ ...encodedMessage, sequence: 0 }));
      yield* fails(decodeMessage({ ...encodedMessage, sequence: 1.5 }));
      yield* fails(decodeMessage({ ...encodedMessage, author: { userId: "u1", name: "Ada" } }));
      yield* fails(
        Schema.decodeUnknownEffect(MessagePage)({
          _tag: "MessagePage",
          messages: [],
          latestSequence: -1,
          hasMore: false,
        }),
      );
      // A stored text is read as it is, whatever today's sending rule says.
      const old = yield* decodeMessage({ ...encodedMessage, text: "" });
      assert.strictEqual(old.text, "");
    }),
  );
});
