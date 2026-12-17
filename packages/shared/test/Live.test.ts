import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  liveClientMessageMaxBytes,
  LiveThreadTyping,
  LiveThreadTypingNotice,
  LiveTyping,
  LiveTypingNotice,
  liveCheckPath,
  liveSocketPath,
  liveSocketUrl,
  readLiveClientMessage,
  readLiveNotice,
  writeLiveClientMessage,
  writeLiveNotice,
} from "../src/index.ts";
import { isReactionEmoji, maxReactionEmojiLength } from "../src/reactionEmoji.ts";

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const parentMessageId = "5d4c3b2a-1908-4f7e-8d6c-5b4a39281706";

describe("the live routes", () => {
  it("live under the workspace", () => {
    assert.strictEqual(liveSocketPath(workspaceId), `/api/workspaces/${workspaceId}/live`);
    assert.strictEqual(liveCheckPath(workspaceId), `/api/workspaces/${workspaceId}/live/check`);
    assert.strictEqual(liveSocketPath("a/b"), "/api/workspaces/a%2Fb/live");
  });

  it("follow the server's origin: ws for http, wss for https", () => {
    assert.strictEqual(
      liveSocketUrl("http://localhost:1337", workspaceId),
      `ws://localhost:1337/api/workspaces/${workspaceId}/live`,
    );
    assert.strictEqual(
      liveSocketUrl("https://example.trycloudflare.com", workspaceId),
      `wss://example.trycloudflare.com/api/workspaces/${workspaceId}/live`,
    );
  });
});

describe("here now on the wire", () => {
  const spaceId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const docId = "6f5e4d3c-2b1a-4c0d-9e8f-7a6b5c4d3e2f";

  it("reads a Space doc's head count, 0 included", () => {
    for (const count of [2, 0]) {
      const notice = { _tag: "SpaceDocHereNow", spaceId, docId, count } as const;
      assert.deepStrictEqual(readLiveNotice(writeLiveNotice(notice)), notice);
    }
  });

  it("refuses a count that is not a whole number, and every field missing", () => {
    for (const bad of [
      { _tag: "SpaceDocHereNow", spaceId, docId, count: 1.5 },
      { _tag: "SpaceDocHereNow", spaceId, docId },
      { _tag: "SpaceDocHereNow", docId, count: 1 },
    ]) {
      assert.isUndefined(readLiveNotice(JSON.stringify(bad)));
    }
  });

  it("reads the counts in Hello, and a Hello from before them as none said", () => {
    const hello = {
      _tag: "Hello",
      protocolVersion: 1,
      people: [],
      hereNow: [{ spaceId, docId, count: 3 }],
    } as const;
    assert.deepStrictEqual(readLiveNotice(writeLiveNotice(hello)), hello);
    const older = readLiveNotice(JSON.stringify({ _tag: "Hello", protocolVersion: 1, people: [] }));
    assert.deepStrictEqual(older, { _tag: "Hello", protocolVersion: 1, people: [] });
  });
});

describe("readLiveNotice", () => {
  it("reads every notice the room writes", () => {
    const notices = [
      {
        _tag: "Hello",
        protocolVersion: 1,
        people: [{ userId: "user-1", presence: "online" }],
      },
      { _tag: "ChannelMessage", channelId, sequence: 7 },
      { _tag: "ChannelMessage", channelId, sequence: 8, authorUserId: "user-1", inMainList: true },
      {
        _tag: "ChannelMessage",
        channelId,
        sequence: 9,
        authorUserId: null,
        inMainList: false,
        isReply: true,
      },
      {
        _tag: "ChannelMessage",
        channelId,
        sequence: 10,
        authorUserId: "user-2",
        inMainList: true,
        isReply: true,
      },
      { _tag: "MessagesChanged", channelId, change: 1 },
      { _tag: "MessagesChanged", channelId, change: 2, mentionsRemoved: true },
      { _tag: "MessagesChanged", channelId, change: 5, countsChanged: true },
      {
        _tag: "MessagesChanged",
        channelId,
        change: 6,
        mentionsRemoved: true,
        countsChanged: true,
        deletedSequence: 12,
      },
      {
        _tag: "MessagesChanged",
        channelId,
        change: 3,
        message: {
          messageId: parentMessageId,
          sequence: 4,
          authorUserId: "user-1",
          inMainList: true,
        },
        mentions: { userIds: ["user-2"], channel: false, here: true },
        mentionsRemoved: false,
      },
      {
        _tag: "MessageReacted",
        channelId,
        messageId: parentMessageId,
        sequence: 4,
        emoji: "🎉",
        reactorUserId: "user-2",
        change: 7,
      },
      { _tag: "ChannelRead", channelId, lastReadSequence: 0 },
      { _tag: "ChannelRead", channelId, lastReadSequence: 9 },
      {
        _tag: "ThreadRead",
        channelId,
        parentMessageId: "8a1f4e9e-0b3c-4d2a-9f5e-6c7b8a9d0e1f",
        lastSeenSequence: 4,
      },
      { _tag: "ThreadFollow", channelId, parentMessageId, following: true, lastSeenSequence: 3 },
      { _tag: "ThreadFollow", channelId, parentMessageId, following: false, lastSeenSequence: 0 },
      { _tag: "ChannelNotifyChanged", channelId, setting: "usual" },
      { _tag: "ChannelNotifyChanged", channelId, setting: "nothing" },
      { _tag: "NotificationSettingsChanged" },
      { _tag: "InboxChanged" },
      { _tag: "ChannelsChanged" },
      { _tag: "MembersChanged" },
      { _tag: "Presence", userId: "user-1", presence: "offline" },
      { _tag: "Presence", userId: "user-1", presence: "hidden" },
      { _tag: "Typing", channelId, userId: "user-1", typing: true },
      { _tag: "ThreadTyping", channelId, parentMessageId, userId: "user-1", typing: true },
    ] as const;
    for (const notice of notices) {
      assert.deepStrictEqual(readLiveNotice(writeLiveNotice(notice)), notice);
    }
  });

  it("ignores a kind it does not know, a known kind it cannot read, and text that is not JSON", () => {
    for (const text of [
      JSON.stringify({ _tag: "SomethingNew", detail: 1 }),
      JSON.stringify({ _tag: "ChannelMessage", channelId: "not-a-uuid", sequence: 1 }),
      JSON.stringify({ _tag: "ChannelMessage", channelId, sequence: 0 }),
      JSON.stringify({ _tag: "ChannelRead", channelId, lastReadSequence: -1 }),
      JSON.stringify({ _tag: "ChannelRead", channelId, lastReadSequence: 1.5 }),
      JSON.stringify({
        _tag: "ThreadRead",
        channelId,
        parentMessageId: "not-a-uuid",
        lastSeenSequence: 1,
      }),
      JSON.stringify({ _tag: "ThreadRead", channelId, lastSeenSequence: 1 }),
      JSON.stringify({ _tag: "ThreadFollow", channelId, parentMessageId, lastSeenSequence: 0 }),
      JSON.stringify({
        _tag: "ThreadFollow",
        channelId,
        parentMessageId,
        following: true,
        lastSeenSequence: -1,
      }),
      JSON.stringify({ _tag: "ChannelNotifyChanged", channelId, setting: "loud" }),
      JSON.stringify({ _tag: "ChannelNotifyChanged", channelId }),
      JSON.stringify({ _tag: "MessagesChanged", channelId, change: 0 }),
      JSON.stringify({ _tag: "MessagesChanged", channelId }),
      // A reaction's notice with no emoji, an empty one, one too long, or one with a control
      // or bidirectional control character.
      JSON.stringify({
        _tag: "MessageReacted",
        channelId,
        messageId: parentMessageId,
        sequence: 4,
        reactorUserId: "user-2",
        change: 7,
      }),
      ...["", "🎉".repeat(maxReactionEmojiLength), "🎉\n", "🎉\u202E"].map((emoji) =>
        JSON.stringify({
          _tag: "MessageReacted",
          channelId,
          messageId: parentMessageId,
          sequence: 4,
          emoji,
          reactorUserId: "user-2",
          change: 7,
        }),
      ),
      JSON.stringify({ channelId, sequence: 1 }),
      "pong",
      "null",
      "",
    ]) {
      assert.isUndefined(readLiveNotice(text), text);
    }
  });

  it("reads a reaction's emoji this runtime's Unicode tables do not know", () => {
    // A private-use character stands for an emoji newer than the app's
    // Electron: the strict rule refuses it.
    const unknown = "\u{E000}";
    assert.isFalse(isReactionEmoji(unknown));
    const notice = {
      _tag: "MessageReacted",
      channelId,
      messageId: parentMessageId,
      sequence: 4,
      emoji: unknown,
      reactorUserId: "user-2",
      change: 7,
    } as const;
    assert.deepStrictEqual(readLiveNotice(JSON.stringify(notice)), notice);
  });

  it("drops fields a newer server adds to a known kind", () => {
    assert.deepStrictEqual(
      readLiveNotice(JSON.stringify({ _tag: "ChannelMessage", channelId, sequence: 3, extra: 1 })),
      { _tag: "ChannelMessage", channelId, sequence: 3 },
    );
  });
});

describe("readLiveClientMessage", () => {
  it("reads every message an app writes", () => {
    const messages = [
      { _tag: "Active" },
      { _tag: "Away" },
      { _tag: "Viewing", channelId },
      { _tag: "Viewing", channelId: null },
      { _tag: "Typing", channelId, typing: false },
      { _tag: "ThreadTyping", channelId, parentMessageId, typing: true },
    ] as const;
    for (const message of messages) {
      assert.deepStrictEqual(readLiveClientMessage(writeLiveClientMessage(message)), message);
    }
  });

  it("tells text that is not JSON from a message it ignores", () => {
    assert.strictEqual(readLiveClientMessage("{"), "not-json");
    assert.strictEqual(readLiveClientMessage("hello"), "not-json");
    assert.strictEqual(readLiveClientMessage(JSON.stringify({ _tag: "Wave" })), "ignored");
    assert.strictEqual(
      readLiveClientMessage(JSON.stringify({ _tag: "Typing", channelId: "x", typing: true })),
      "ignored",
    );
    assert.strictEqual(readLiveClientMessage("42"), "ignored");
    assert.strictEqual(
      readLiveClientMessage(
        JSON.stringify({ _tag: "ThreadTyping", channelId, parentMessageId: "x", typing: true }),
      ),
      "ignored",
    );
    assert.strictEqual(
      readLiveClientMessage(JSON.stringify({ _tag: "ThreadTyping", channelId, typing: true })),
      "ignored",
    );
  });
});

describe("thread typing", () => {
  const isTyping = Schema.is(LiveTyping);
  const isTypingNotice = Schema.is(LiveTypingNotice);
  const isThreadTyping = Schema.is(LiveThreadTyping);
  const isThreadTypingNotice = Schema.is(LiveThreadTypingNotice);
  const threadTyping = { _tag: "ThreadTyping", channelId, parentMessageId, typing: true } as const;
  const threadTypingNotice = { ...threadTyping, userId: "user-1" } as const;

  it("is never read as typing in the channel, nor the reverse", () => {
    // An app that knows only `Typing` must not show thread typing in the channel's line.
    assert.isFalse(isTyping(threadTyping));
    assert.isFalse(isTypingNotice(threadTypingNotice));
    assert.isFalse(isThreadTyping({ _tag: "Typing", channelId, typing: true }));
    assert.isFalse(
      isThreadTypingNotice({ _tag: "Typing", channelId, userId: "user-1", typing: true }),
    );
  });

  it("stays far under the client message cap, with a long user id in the notice", () => {
    const longest = Math.max(
      new TextEncoder().encode(writeLiveClientMessage({ ...threadTyping, typing: false })).length,
      new TextEncoder().encode(
        writeLiveNotice({ ...threadTypingNotice, userId: "u".repeat(64), typing: false }),
      ).length,
    );
    assert.isBelow(longest, liveClientMessageMaxBytes / 4);
  });
});
