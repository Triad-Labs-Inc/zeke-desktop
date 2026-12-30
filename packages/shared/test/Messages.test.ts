import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  channelMessagesPath,
  channelReadPath,
  ChannelReadPosition,
  ChannelSequences,
  channelSequencesPath,
  EditMessageRequest,
  isDroppedMessage,
  MarkChannelReadRequest,
  Message,
  MessageChanges,
  MessageDeleted,
  messageChangesMaxLimit,
  MessageEdited,
  MessagePage,
  messagePath,
  messageReactionPath,
  messageSlackRetryPath,
  messagesChangedAfterPath,
  messagePageMaxLimit,
  messagePageSize,
  messagesAfterPath,
  messagesBeforePath,
  messagesByPositionPath,
  MessageSent,
  sendMessagePath,
  MessageText,
  SendMessageRequest,
  excerptOf,
  threadExcerptLength,
  ThreadPage,
  threadRepliesPath,
} from "../src/index.ts";
import { isReactionEmoji, maxReactionEmojiLength } from "../src/reactionEmoji.ts";

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const messageId = "0e1d2c3b-4a59-4687-9a6b-5c4d3e2f1a0b";
const clientMessageId = "7b6a5948-3726-4154-8a3b-2c1d0e9f8a7b";
const parentMessageId = "5d4c3b2a-1908-4f7e-8d6c-5b4a39281706";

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

  it.effect("takes a reply's parent and its flag, and ignores other fields", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(SendMessageRequest);
      assert.deepStrictEqual(yield* decode({ clientMessageId, text: "hi", parentMessageId }), {
        clientMessageId,
        text: "hi",
        parentMessageId,
      });
      assert.deepStrictEqual(
        yield* decode({ clientMessageId, text: "hi", parentMessageId, alsoInChannel: true }),
        { clientMessageId, text: "hi", parentMessageId, alsoInChannel: true },
      );
      assert.deepStrictEqual(
        yield* decode({ clientMessageId, text: "hi", alsoInChannel: false, kind: "event" }),
        { clientMessageId, text: "hi", alsoInChannel: false },
      );
    }),
  );

  it.effect("refuses alsoInChannel without a parent, and a parent that is not a UUID", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(SendMessageRequest);
      yield* fails(decode({ clientMessageId, text: "hi", alsoInChannel: true }));
      yield* fails(decode({ clientMessageId, text: "hi", parentMessageId: "not-a-uuid" }));
      yield* fails(decode({ clientMessageId, text: "hi", parentMessageId: null }));
      yield* fails(decode({ clientMessageId, text: "hi", parentMessageId, alsoInChannel: "yes" }));
    }),
  );

  it.effect("takes the name of the agent that sends it: one plain line, never padded", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(SendMessageRequest);
      // A zero-width joiner is part of an emoji.
      for (const sentByAgent of ["Claude Code", "x".repeat(64), "👩\u200d💻", "字"]) {
        const body = { clientMessageId, text: "hi", sentByAgent };
        assert.deepStrictEqual(yield* decode(body), body);
      }
      for (const sentByAgent of [
        "",
        " ",
        " Codex",
        "Codex ",
        "x".repeat(65),
        "Co\ndex",
        "Co\u0000dex",
        "Co\u2028dex",
        "Co\u202edex",
        "Co\u061cdex",
        "\u200b",
        "\u200c\u200d",
        "\ufeff",
        "\u3164",
        "\u2800",
        "Co\ud800dex",
        null,
        42,
      ]) {
        yield* fails(decode({ clientMessageId, text: "hi", sentByAgent }));
      }
    }),
  );

  it.effect("takes up to ten distinct files, and then the text may be empty", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(SendMessageRequest);
      const fileIds = Array.from({ length: 11 }, () => crypto.randomUUID());
      assert.deepStrictEqual(
        yield* decode({ clientMessageId, text: "", fileIds: fileIds.slice(0, 10) }),
        { clientMessageId, text: "", fileIds: fileIds.slice(0, 10) },
      );
      assert.deepStrictEqual(
        yield* decode({ clientMessageId, text: "  ", fileIds: fileIds.slice(0, 1) }),
        { clientMessageId, text: "  ", fileIds: fileIds.slice(0, 1) },
      );
      // Eleven, one twice, one that is not a uuid, or none with no text.
      yield* fails(decode({ clientMessageId, text: "hi", fileIds }));
      const first = fileIds[0] ?? "";
      yield* fails(decode({ clientMessageId, text: "hi", fileIds: [first, first.toUpperCase()] }));
      yield* fails(decode({ clientMessageId, text: "hi", fileIds: ["not-a-uuid"] }));
      yield* fails(decode({ clientMessageId, text: "", fileIds: [] }));
      yield* fails(decode({ clientMessageId, text: "\u0000", fileIds: [first] }));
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

  it("build a thread's page queries, leaving out what is not given", () => {
    const thread = `${base}/${parentMessageId}/replies`;
    assert.strictEqual(threadRepliesPath(workspaceId, channelId, parentMessageId), thread);
    assert.strictEqual(
      threadRepliesPath(workspaceId, channelId, parentMessageId, { before: 9 }),
      `${thread}?before=9`,
    );
    assert.strictEqual(
      threadRepliesPath(workspaceId, channelId, parentMessageId, { before: 9, limit: 20 }),
      `${thread}?before=9&limit=20`,
    );
    assert.strictEqual(
      threadRepliesPath(workspaceId, channelId, parentMessageId, { limit: 20 }),
      `${thread}?limit=20`,
    );
    assert.strictEqual(
      threadRepliesPath("a", "b", "c/d?e"),
      "/api/workspaces/a/channels/b/messages/c%2Fd%3Fe/replies",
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
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
} as const;

const encodedSummary = {
  replyCount: 2,
  lastReplyAt: "2026-11-27T10:05:00.000Z",
  lastReplySequence: 6,
  recentRepliers: [
    { userId: "u2", name: "Linus" },
    { userId: "u3", name: null },
  ],
  following: true,
  lastSeenSequence: 5,
} as const;

/** A parent with two replies. */
const encodedParent = {
  ...encodedMessage,
  id: parentMessageId,
  sequence: 4,
  thread: encodedSummary,
} as const;

/** The second reply in its thread, also sent to the channel. */
const encodedReply = {
  ...encodedMessage,
  sequence: 6,
  reply: {
    parentMessageId,
    parentSequence: 4,
    parentExcerpt: "  hello  ",
    parentExcerptCut: false,
    alsoInChannel: true,
    thread: encodedSummary,
  },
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

  it.effect("carry the agent that sent it beside its author, who stays a person", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(Message);
      const sent = yield* decode({ ...encodedMessage, sentByAgent: "Claude Code" });
      assert.strictEqual(sent.sentByAgent, "Claude Code");
      assert.strictEqual(sent.author?.["_tag"], "Person");
      assert.isUndefined((yield* decode(encodedMessage)).sentByAgent);
      yield* fails(decode({ ...encodedMessage, sentByAgent: "x".repeat(65) }));
    }),
  );

  it.effect("carry a parent's thread summary and a reply's mark", () =>
    Effect.gen(function* () {
      const page = {
        _tag: "MessagePage",
        messages: [encodedParent, encodedReply],
        latestSequence: 6,
        hasMore: false,
      } as const;
      const decoded = yield* Schema.decodeEffect(MessagePage)(page);
      assert.strictEqual(decoded.messages[0]?.thread?.replyCount, 2);
      assert.strictEqual(decoded.messages[1]?.reply?.thread.lastReplySequence, 6);
      assert.deepStrictEqual(yield* Schema.encodeEffect(MessagePage)(decoded), page);
    }),
  );

  it.effect("refuse a message without the thread fields, or with a bad summary or mark", () =>
    Effect.gen(function* () {
      const decodeMessage = Schema.decodeUnknownEffect(Message);
      const { thread: _thread, ...withoutThread } = encodedMessage;
      const { reply: _reply, ...withoutReply } = encodedMessage;
      yield* fails(decodeMessage(withoutThread));
      yield* fails(decodeMessage(withoutReply));
      for (const thread of [
        { ...encodedSummary, replyCount: 0 },
        { ...encodedSummary, replyCount: 1.5 },
        { ...encodedSummary, lastReplySequence: 0 },
        { ...encodedSummary, lastReplyAt: "yesterday" },
        { ...encodedSummary, lastSeenSequence: -1 },
        { ...encodedSummary, following: "yes" },
        { ...encodedSummary, recentRepliers: [{ userId: "u2" }] },
        {
          ...encodedSummary,
          recentRepliers: ["u1", "u2", "u3", "u4"].map((userId) => ({ userId, name: "A" })),
        },
      ]) {
        yield* fails(decodeMessage({ ...encodedParent, thread }));
      }
      for (const reply of [
        { ...encodedReply.reply, parentMessageId: "not-a-uuid" },
        { ...encodedReply.reply, parentSequence: 0 },
        { ...encodedReply.reply, alsoInChannel: null },
        { ...encodedReply.reply, thread: null },
      ]) {
        yield* fails(decodeMessage({ ...encodedReply, reply }));
      }
    }),
  );

  it.effect("read a summary from a server from before repliers and seen positions", () =>
    Effect.gen(function* () {
      const { recentRepliers: _r, following: _f, lastSeenSequence: _l, ...older } = encodedSummary;
      const decoded = yield* Schema.decodeEffect(Message)({ ...encodedParent, thread: older });
      assert.deepStrictEqual(
        [
          decoded.thread?.recentRepliers,
          decoded.thread?.following,
          decoded.thread?.lastSeenSequence,
        ],
        [[], false, 0],
      );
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

describe("a message's mentions", () => {
  it.effect("decode and encode back, and read as none from a server from before mentions", () =>
    Effect.gen(function* () {
      const decodeMessage = Schema.decodeUnknownEffect(Message);
      const mentioning = {
        ...encodedMessage,
        text: "<@u2> <!here>",
        mentions: { people: [{ userId: "u2", name: "Linus" }], channel: false, here: true },
        mentionsReader: true,
      } as const;
      const decoded = yield* decodeMessage(mentioning);
      assert.deepStrictEqual(decoded.mentions, mentioning.mentions);
      assert.deepStrictEqual(yield* Schema.encodeEffect(Message)(decoded), mentioning);
      const { mentions: _mentions, mentionsReader: _reader, ...older } = encodedMessage;
      const fromOlder = yield* decodeMessage(older);
      assert.isNull(fromOlder.mentions);
      assert.isFalse(fromOlder.mentionsReader);
      yield* fails(decodeMessage({ ...mentioning, mentions: { people: [], channel: "yes" } }));
    }),
  );
});

describe("an edited message", () => {
  it("has its own path and a catch-up query of its channel's changes", () => {
    const base = `/api/workspaces/${workspaceId}/channels/${channelId}/messages`;
    assert.strictEqual(messagePath(workspaceId, channelId, messageId), `${base}/${messageId}`);
    assert.strictEqual(messagePath(workspaceId, channelId, "a/b"), `${base}/a%2Fb`);
    assert.strictEqual(
      messagesChangedAfterPath(workspaceId, channelId, { changedAfter: 0 }),
      `${base}?changedAfter=0`,
    );
    assert.strictEqual(
      messagesChangedAfterPath(workspaceId, channelId, {
        changedAfter: 12,
        limit: messageChangesMaxLimit,
      }),
      `${base}?changedAfter=12&limit=100`,
    );
  });

  it.effect("checks its new text as a sent one is", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(EditMessageRequest);
      assert.deepStrictEqual(yield* decode({ text: " new " }), { text: " new " });
      // An empty text decodes: the server refuses it for a message with no file.
      assert.deepStrictEqual(yield* decode({ text: "" }), { text: "" });
      for (const text of ["a".repeat(10_001), "a\u0000b"]) {
        yield* fails(decode({ text }));
      }
      yield* fails(decode({}));
      // An edit request's id: optional, so an older app still edits, and a UUID.
      const editId = "6f1c1a52-6f53-4c2e-9d0e-2a7c4b1e8f10";
      assert.deepStrictEqual(yield* decode({ text: "new", editId }), { text: "new", editId });
      yield* fails(decode({ text: "new", editId: "not-a-uuid" }));
    }),
  );

  it.effect(
    "carries when it was edited and its change, and reads as never from an older server",
    () =>
      Effect.gen(function* () {
        const decodeMessage = Schema.decodeUnknownEffect(Message);
        const edited = {
          ...encodedMessage,
          editedAt: "2026-11-30T10:00:00.000Z",
          change: 3,
        } as const;
        const decoded = yield* decodeMessage(edited);
        assert.strictEqual(decoded.change, 3);
        assert.deepStrictEqual(yield* Schema.encodeEffect(Message)(decoded), edited);
        const never = { ...encodedMessage, editedAt: null, change: null } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(Message)(yield* decodeMessage(never)),
          never,
        );
        // A server from before edits sends neither, and an app from before
        // them drops both.
        const fromOlder = yield* decodeMessage(encodedMessage);
        assert.isUndefined(fromOlder.editedAt);
        assert.isUndefined(fromOlder.change);
        yield* fails(decodeMessage({ ...edited, change: 0 }));
        yield* fails(decodeMessage({ ...edited, editedAt: "yesterday" }));

        const page = {
          _tag: "MessagePage",
          messages: [edited],
          latestSequence: 1,
          latestChange: 3,
          hasMore: false,
        } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(MessagePage)(yield* Schema.decodeEffect(MessagePage)(page)),
          page,
        );
        yield* fails(Schema.decodeUnknownEffect(MessagePage)({ ...page, latestChange: -1 }));

        const changes = {
          _tag: "MessageChanges",
          messages: [edited],
          latestChange: 3,
          hasMore: false,
        } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(MessageChanges)(
            yield* Schema.decodeEffect(MessageChanges)(changes),
          ),
          changes,
        );
        const answer = { _tag: "MessageEdited", message: edited } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(MessageEdited)(
            yield* Schema.decodeEffect(MessageEdited)(answer),
          ),
          answer,
        );
      }),
  );
});

describe("a deleted message", () => {
  it.effect("carries when it was deleted, and reads as not deleted from an older server", () =>
    Effect.gen(function* () {
      const decodeMessage = Schema.decodeUnknownEffect(Message);
      const deleted = {
        ...encodedMessage,
        author: null,
        text: "",
        mentions: null,
        editedAt: null,
        change: 4,
        deletedAt: "2026-11-30T11:00:00.000Z",
      } as const;
      const decoded = yield* decodeMessage(deleted);
      assert.deepStrictEqual(yield* Schema.encodeEffect(Message)(decoded), deleted);
      assert.isUndefined((yield* decodeMessage(encodedMessage)).deletedAt);
      yield* fails(decodeMessage({ ...deleted, deletedAt: "yesterday" }));
      const answer = { _tag: "MessageDeleted", messages: [deleted], change: 4 } as const;
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(MessageDeleted)(
          yield* Schema.decodeEffect(MessageDeleted)(answer),
        ),
        answer,
      );
      yield* fails(Schema.decodeUnknownEffect(MessageDeleted)({ ...answer, change: 0 }));
    }),
  );

  it("is dropped unless it still has a thread", () => {
    const at = "2026-11-30T11:00:00.000Z";
    assert.isFalse(isDroppedMessage({ thread: null }));
    assert.isFalse(isDroppedMessage({ deletedAt: null, thread: null }));
    assert.isFalse(isDroppedMessage({ deletedAt: at, thread: { replyCount: 1 } }));
    assert.isTrue(isDroppedMessage({ deletedAt: at, thread: null }));
  });
});

describe("a message's reactions", () => {
  it.effect("read by shape only: an emoji this runtime does not know, and wider caps", () =>
    Effect.gen(function* () {
      const decodePage = Schema.decodeUnknownEffect(MessagePage);
      // A ZWJ sequence no Unicode names yet: a newer server's runtime may.
      const unknown = "\u{1F408}\u200D\u{1F984}";
      assert.isFalse(isReactionEmoji(unknown));
      const people = Array.from({ length: 12 }, (_, index) => ({
        userId: `u${index}`,
        name: `Person ${index}`,
      }));
      const reactions = [
        { emoji: unknown, count: 13, reacted: true, people },
        ...Array.from({ length: 24 }, (_, index) => ({
          emoji: String.fromCodePoint(0x1f600 + index),
          count: 1,
          reacted: false,
          people: [],
        })),
      ];
      const page = yield* decodePage({
        _tag: "MessagePage",
        messages: [{ ...encodedMessage, reactions }],
        latestSequence: 1,
        hasMore: false,
      });
      assert.strictEqual(page.messages[0]?.reactions?.[0]?.emoji, unknown);
      assert.lengthOf(page.messages[0]?.reactions ?? [], 25);
      // Still refused: an empty emoji, a control character, a negative count.
      const decodeMessage = Schema.decodeUnknownEffect(Message);
      for (const reaction of [
        { emoji: "", count: 1, reacted: false, people: [] },
        { emoji: "a\u0007", count: 1, reacted: false, people: [] },
        { emoji: "x".repeat(maxReactionEmojiLength + 1), count: 1, reacted: false, people: [] },
        { emoji: "👍", count: -1, reacted: false, people: [] },
      ]) {
        yield* fails(decodeMessage({ ...encodedMessage, reactions: [reaction] }));
      }
    }),
  );
});

describe("ThreadPage", () => {
  it.effect("decodes the encoded form and encodes it back unchanged", () =>
    Effect.gen(function* () {
      const page = {
        _tag: "ThreadPage",
        parent: encodedParent,
        replies: [
          { ...encodedReply, sequence: 5, reply: { ...encodedReply.reply, alsoInChannel: false } },
          encodedReply,
        ],
        latestSequence: 8,
        hasMore: false,
      } as const;
      const decoded = yield* Schema.decodeEffect(ThreadPage)(page);
      assert.strictEqual(decoded.parent.thread?.replyCount, 2);
      assert.deepStrictEqual(yield* Schema.encodeEffect(ThreadPage)(decoded), page);
    }),
  );

  it.effect("refuses a page without a parent or with a latest sequence below 1", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(ThreadPage);
      const page = {
        _tag: "ThreadPage",
        parent: encodedParent,
        replies: [],
        latestSequence: 4,
        hasMore: false,
      };
      yield* decode(page);
      yield* fails(decode({ ...page, parent: null }));
      yield* fails(decode({ ...page, latestSequence: 0 }));
      yield* fails(decode({ ...page, _tag: "MessagePage" }));
    }),
  );

  it("cuts a parent's excerpt at 80 characters, by code points, and says whether it cut", () => {
    assert.strictEqual(threadExcerptLength, 80);
    assert.deepStrictEqual(excerptOf("short"), { excerpt: "short", cut: false });
    assert.deepStrictEqual(excerptOf("x".repeat(80)), { excerpt: "x".repeat(80), cut: false });
    assert.deepStrictEqual(excerptOf("x".repeat(81)), { excerpt: "x".repeat(80), cut: true });
    assert.deepStrictEqual(excerptOf("😀".repeat(80)), { excerpt: "😀".repeat(80), cut: false });
    assert.deepStrictEqual(excerptOf(`${"a".repeat(79)}😀b`), {
      excerpt: `${"a".repeat(79)}😀`,
      cut: true,
    });
  });
});

describe("read state", () => {
  it.effect(
    "ChannelSequences carries each channel's read position and a capped unread count, if any",
    () =>
      Effect.gen(function* () {
        const decode = Schema.decodeUnknownEffect(ChannelSequences);
        const entry = { channelId, latestSequence: 9, lastReadSequence: 4, unreadCount: 5 };
        const answer = {
          _tag: "ChannelSequences" as const,
          channels: [entry],
          unlistedConversationIds: [],
        };
        assert.deepStrictEqual(yield* decode(answer), answer);
        yield* decode({ ...answer, channels: [{ ...entry, unreadCount: 100 }] });
        // A server from before read positions sends none: still read.
        const older = { channelId, latestSequence: 9 };
        assert.deepStrictEqual(yield* decode({ ...answer, channels: [older] }), {
          ...answer,
          channels: [older],
        });
        yield* decode({ ...answer, channels: [{ ...entry, mentionCount: 100 }] });
        yield* decode({ ...answer, channels: [{ ...entry, notifySetting: "nothing" }] });
        yield* decode({ ...answer, channels: [{ ...entry, latestChange: 0 }] });
        yield* decode({ ...answer, channels: [{ ...entry, latestChange: 12 }] });
        for (const wrong of [
          { ...entry, latestChange: -1 },
          { ...entry, notifySetting: "loud" },
          { ...entry, mentionCount: 101 },
          { ...entry, mentionCount: -1 },
          { ...entry, unreadCount: 101 },
          { ...entry, unreadCount: -1 },
          { ...entry, lastReadSequence: -1 },
        ]) {
          yield* fails(decode({ ...answer, channels: [wrong] }));
        }
      }),
  );

  it.effect(
    "marking read takes a whole sequence of 0 or more and answers the position stored",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(
          channelReadPath(workspaceId, channelId),
          `/api/workspaces/${workspaceId}/channels/${channelId}/read`,
        );
        const decodeRequest = Schema.decodeUnknownEffect(MarkChannelReadRequest);
        assert.deepStrictEqual(yield* decodeRequest({ sequence: 0 }), { sequence: 0 });
        assert.deepStrictEqual(yield* decodeRequest({ sequence: 7, extra: true }), { sequence: 7 });
        for (const wrong of [{}, { sequence: -1 }, { sequence: 1.5 }, { sequence: "3" }]) {
          yield* fails(decodeRequest(wrong));
        }
        const answer = { _tag: "ChannelReadPosition", channelId, lastReadSequence: 7 } as const;
        const decoded = yield* Schema.decodeEffect(ChannelReadPosition)(answer);
        assert.deepStrictEqual(yield* Schema.encodeEffect(ChannelReadPosition)(decoded), answer);
      }),
  );
});

describe("messages by position", () => {
  const base = `/api/workspaces/${workspaceId}/channels/${channelId}/messages`;

  it("have paths of their own, which never name a sequence", () => {
    assert.strictEqual(messagesByPositionPath(workspaceId, channelId), `${base}?positions=1`);
    assert.strictEqual(
      messagesByPositionPath(workspaceId, channelId, { beforePosition: 41, limit: 20 }),
      `${base}?positions=1&beforePosition=41&limit=20`,
    );
    assert.strictEqual(
      messagesByPositionPath(workspaceId, channelId, { afterPosition: 0 }),
      `${base}?positions=1&afterPosition=0`,
    );
    assert.strictEqual(
      messagesChangedAfterPath(workspaceId, channelId, { changedAfter: 3, positions: true }),
      `${base}?positions=1&changedAfter=3`,
    );
    assert.strictEqual(
      threadRepliesPath(workspaceId, channelId, messageId, { before: 9, positions: true }),
      `${base}/${messageId}/replies?positions=1&before=9`,
    );
    assert.strictEqual(sendMessagePath(workspaceId, channelId), base);
    assert.strictEqual(
      sendMessagePath(workspaceId, channelId, { positions: true }),
      `${base}?positions=1`,
    );
    // An edit, a delete and a reaction answer their messages by position too;
    // Try again's path, built on the message's, never carries the query.
    assert.strictEqual(
      messagePath(workspaceId, channelId, messageId, { positions: true }),
      `${base}/${messageId}?positions=1`,
    );
    assert.strictEqual(
      messageReactionPath(workspaceId, channelId, messageId, "👍"),
      `${base}/${messageId}/reactions/%F0%9F%91%8D`,
    );
    assert.strictEqual(
      messageReactionPath(workspaceId, channelId, messageId, "👍", { positions: true }),
      `${base}/${messageId}/reactions/%F0%9F%91%8D?positions=1`,
    );
    assert.strictEqual(
      messageSlackRetryPath(workspaceId, channelId, messageId),
      `${base}/${messageId}/slack-retry`,
    );
    assert.strictEqual(
      channelSequencesPath(workspaceId),
      `/api/workspaces/${workspaceId}/channel-sequences`,
    );
    assert.strictEqual(
      channelSequencesPath(workspaceId, { positions: true }),
      `/api/workspaces/${workspaceId}/channel-sequences?positions=1`,
    );
  });

  it.effect(
    "read a message's position, a reply's parent's, a link's line and the largest position; refuse what is not one",
    () =>
      Effect.gen(function* () {
        const decodeMessage = Schema.decodeUnknownEffect(Message);
        const line = {
          ...encodedMessage,
          text: "",
          author: null,
          position: 41,
          event: { _tag: "SlackLinked", slackChannelName: "general" },
        };
        const decoded = yield* decodeMessage(line);
        assert.strictEqual(decoded.position, 41);
        assert.deepStrictEqual(decoded.event, { _tag: "SlackLinked", slackChannelName: "general" });
        const reply = yield* decodeMessage({
          ...encodedReply,
          reply: { ...encodedReply.reply, parentPosition: 39 },
        });
        assert.strictEqual(reply.reply?.parentPosition, 39);
        for (const position of [0, -1, 1.5, "41"]) {
          yield* fails(decodeMessage({ ...encodedMessage, position }));
        }
        yield* fails(decodeMessage({ ...line, event: { _tag: "SlackLinked" } }));
        const page = yield* Schema.decodeUnknownEffect(MessagePage)({
          _tag: "MessagePage",
          messages: [line],
          latestSequence: 1,
          latestPosition: 41,
          hasMore: false,
        });
        assert.strictEqual(page.latestPosition, 41);
        yield* fails(
          Schema.decodeUnknownEffect(MessagePage)({
            _tag: "MessagePage",
            messages: [],
            latestSequence: 0,
            latestPosition: -1,
            hasMore: false,
          }),
        );
        const sent = yield* Schema.decodeUnknownEffect(MessageSent)({
          _tag: "MessageSent",
          message: line,
          latestSequence: 1,
          latestPosition: 41,
        });
        assert.strictEqual(sent.latestPosition, 41);
      }),
  );
});
