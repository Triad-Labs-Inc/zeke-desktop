import { assert, describe, it } from "@effect/vitest";
import { DateTime, Option, Schema } from "effect";
import { MessagesView, type MessagesViewEncoded, SendReplyRequest } from "../src/index.ts";

const channel: NonNullable<MessagesViewEncoded["channel"]> = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  status: "loaded",
  messages: [
    {
      id: "30000000-0000-4000-8000-000000000001",
      sequence: 1,
      position: 1,
      author: { userId: "ada", name: "Ada" },
      isOwn: true,
      text: "Hello **there**",
      sentAt: "2026-11-27T12:00:00.000Z",
      event: null,
      thread: {
        replyCount: 2,
        lastReplyAt: "2026-11-27T12:05:00.000Z",
        lastReplySequence: 5,
        recentRepliers: [
          { userId: "grace", name: "Grace" },
          { userId: "gone", name: null },
        ],
        following: true,
        lastSeenSequence: 4,
        hasNew: true,
      },
      reply: null,
      mentions: null,
      mentionsReader: false,
      editedAt: "2026-11-27T12:10:00.000Z",
      change: 1,
      canEdit: true,
      deleted: false,
      reactions: [
        { emoji: "👍", count: 2, reacted: true, people: [{ userId: "u-2", name: "Linus" }] },
      ],
    },
    {
      id: "30000000-0000-4000-8000-000000000002",
      sequence: 2,
      position: 2,
      author: null,
      isOwn: false,
      text: "From an account that no longer exists",
      sentAt: "2026-11-27T12:01:00.000Z",
      event: null,
      thread: null,
      reply: {
        parentMessageId: "30000000-0000-4000-8000-000000000001",
        parentSequence: 1,
        parentExcerpt: "Hello **there**",
        parentExcerptCut: false,
        alsoInChannel: true,
      },
      mentions: null,
      mentionsReader: false,
      editedAt: null,
      change: 0,
      canEdit: false,
      deleted: false,
      reactions: [],
    },
    {
      id: "30000000-0000-4000-8000-000000000003",
      sequence: 3,
      position: 3,
      author: { userId: "ada", name: "Ada" },
      isOwn: true,
      text: "",
      sentAt: "2026-11-27T12:02:00.000Z",
      event: { people: [{ userId: "linus", name: "Linus" }], sharedHistory: true },
      thread: null,
      reply: null,
      mentions: null,
      mentionsReader: false,
      editedAt: null,
      change: 0,
      canEdit: false,
      deleted: false,
      reactions: [],
    },
    {
      id: "30000000-0000-4000-8000-000000000004",
      sequence: 4,
      position: 4,
      author: null,
      isOwn: false,
      text: "",
      sentAt: "2026-11-27T12:03:00.000Z",
      event: null,
      thread: {
        replyCount: 1,
        lastReplyAt: "2026-11-27T12:06:00.000Z",
        lastReplySequence: 6,
        recentRepliers: [],
        following: false,
        lastSeenSequence: 0,
        hasNew: false,
      },
      reply: null,
      mentions: null,
      mentionsReader: false,
      editedAt: null,
      change: 3,
      canEdit: false,
      deleted: true,
      reactions: [],
    },
    {
      // The line of a Slack link to this channel, at the link's place by time.
      id: "30000000-0000-4000-8000-000000000005",
      sequence: 5,
      position: 45,
      author: null,
      isOwn: false,
      text: "",
      sentAt: "2026-11-27T12:04:00.000Z",
      event: { slackChannelName: "general" },
      thread: null,
      reply: null,
      mentions: null,
      mentionsReader: false,
      editedAt: null,
      change: 0,
      canEdit: false,
      deleted: false,
      reactions: [],
    },
  ],
  hasOlder: false,
  olderStatus: "idle",
  unsent: [
    {
      clientMessageId: "40000000-0000-4000-8000-000000000001",
      text: "Not sent yet",
      status: "not-sent",
      problem: "Join this channel to post in it.",
      canDelete: true,
      canTryAgain: true,
      authorName: "Ada",
      reply: null,
    },
    {
      clientMessageId: "40000000-0000-4000-8000-000000000002",
      text: "Waiting",
      status: "waiting",
      problem: null,
      canDelete: false,
      canTryAgain: false,
      authorName: "Ada",
      reply: {
        parentMessageId: "30000000-0000-4000-8000-000000000001",
        parentExcerpt: "Hello **there**",
        parentExcerptCut: true,
        alsoInChannel: false,
      },
    },
  ],
  unsentReplies: [
    { parentMessageId: "30000000-0000-4000-8000-000000000001", waiting: 1, notSent: 0 },
  ],
  thread: {
    parentMessageId: "30000000-0000-4000-8000-000000000001",
    parent: null,
    replies: [],
    status: "unreachable",
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    newAfterSequence: null,
    following: false,
  },
  sendQueueStatus: "offline",
  queueFull: { scope: "channel", count: 100 },
  savedOnComputer: false,
  edits: [{ messageId: "m-1", text: "Fixed", status: "failed", problem: "offline" }],
  deletes: [
    { messageId: "m-2", status: "deleting", problem: null },
    { messageId: "m-3", status: "failed", problem: "not-allowed" },
  ],
  editAvailability: "offline",
  moderates: true,
  reactionFailures: [{ messageId: "message-2", emoji: "🎉", on: false, problem: "offline" }],
};

const view: MessagesViewEncoded = {
  _tag: "MessagesView",
  channel,
  unsentCounts: [
    {
      accountId: "ada",
      workspaceId: channel.workspaceId,
      channelId: channel.channelId,
      waiting: 1,
      notSent: 1,
      gone: 0,
    },
  ],
  goneUnsent: [
    {
      accountId: "ada",
      workspaceId: channel.workspaceId,
      workspaceName: "Analytical Engine",
      channelId: "20000000-0000-4000-8000-000000000002",
      channelName: "plans",
      clientMessageId: "40000000-0000-4000-8000-000000000003",
      text: "Gone with its channel",
      problem: null,
      canTryAgain: false,
      reply: null,
    },
  ],
  uncheckedAccounts: ["grace"],
  notice: null,
};

describe("MessagesView", () => {
  it("crosses IPC unchanged, with each date as an ISO string", () => {
    const decoded = Schema.decodeSync(MessagesView)(view);
    const sentAt = decoded.channel?.messages[0]?.sentAt;
    assert.isTrue(sentAt !== undefined && DateTime.isDateTime(sentAt));
    assert.deepStrictEqual(Schema.encodeSync(MessagesView)(decoded), view);
    assert.deepStrictEqual(
      Schema.decodeSync(MessagesView)({
        ...view,
        channel: null,
        unsentCounts: [],
        goneUnsent: [],
        uncheckedAccounts: [],
      }),
      {
        _tag: "MessagesView",
        channel: null,
        unsentCounts: [],
        goneUnsent: [],
        uncheckedAccounts: [],
        notice: null,
      },
    );
  });

  it("refuses a status, an older status, an unsent or send queue status it does not know", () => {
    const decode = Schema.decodeUnknownOption(MessagesView);
    for (const changed of [
      { ...channel, status: "failed" },
      { ...channel, olderStatus: "done" },
      { ...channel, unsent: [{ ...channel.unsent[0], status: "queued" }] },
      { ...channel, unsent: [{ ...channel.unsent[0], clientMessageId: undefined }] },
      { ...channel, sendQueueStatus: "unknown" },
      { ...channel, sendQueueStatus: "sending" },
      { ...channel, queueFull: { scope: "workspace", count: 1 } },
      { ...channel, messages: [{ ...channel.messages[0], sentAt: "yesterday" }] },
      { ...channel, moderates: "admin" },
      { ...channel, deletes: [{ messageId: "m-2", status: "queued", problem: null }] },
      { ...channel, deletes: [{ messageId: "m-2", status: "failed", problem: "invalid" }] },
      { ...channel, thread: { ...channel.thread, status: "gone" } },
    ]) {
      assert.isTrue(Option.isNone(decode({ ...view, channel: changed })));
    }
  });
});

describe("SendReplyRequest", () => {
  it("takes a parent that is a message id, and the flag", () => {
    const decode = Schema.decodeUnknownOption(SendReplyRequest);
    const parentMessageId = "30000000-0000-4000-8000-000000000001";
    assert.isTrue(Option.isSome(decode({ parentMessageId, alsoInChannel: true })));
    assert.isTrue(Option.isNone(decode({ parentMessageId: "m-1", alsoInChannel: true })));
    assert.isTrue(Option.isNone(decode({ parentMessageId })));
  });
});
