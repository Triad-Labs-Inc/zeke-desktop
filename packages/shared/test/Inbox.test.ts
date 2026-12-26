import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import {
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  MarkInboxItemReadRequest,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
} from "../src/index.ts";
import {
  inboxFilterValues,
  inboxItemKeyOf,
  inboxReactorsNamed,
  isInboxFilter,
} from "../src/inboxFilters.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const channelId = "22222222-2222-4222-8222-222222222222";
const messageId = "33333333-3333-4333-8333-333333333333";

const fails = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect).pipe(Effect.asVoid);

const place = {
  channelId,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
} as const;

const mention = {
  _tag: "InboxMention",
  itemKey: inboxItemKeyOf("mention", messageId),
  activityAt: "2026-12-07T10:00:00.000Z",
  isUnread: true,
  ...place,
  messageId,
  sequence: 4,
  parentMessageId: null,
  mentionKind: "here",
  author: { _tag: "Person", userId: "user-1", name: "Ada", image: null },
  slackAuthor: null,
  excerpt: "@here look",
  excerptCut: false,
  createdAt: "2026-12-07T10:00:00.000Z",
  fileCount: 0,
} as const;

const thread = {
  _tag: "InboxThread",
  itemKey: inboxItemKeyOf("thread", messageId),
  activityAt: "2026-12-07T09:00:00.000Z",
  isUnread: false,
  ...place,
  parentMessageId: messageId,
  parentSequence: 2,
  parentAuthor: null,
  parentSlackAuthor: null,
  parentExcerpt: "parent",
  parentExcerptCut: false,
  parentCreatedAt: "2026-12-07T08:30:00.000Z",
  parentFileCount: 0,
  replyCount: 1,
  lastReplyAt: "2026-12-07T09:00:00.000Z",
  lastReplySequence: 3,
  lastSeenSequence: 3,
  recentRepliers: [],
  latestReply: null,
} as const;

const reaction = {
  _tag: "InboxReaction",
  itemKey: inboxItemKeyOf("reaction", messageId),
  activityAt: "2026-12-07T08:00:00.000Z",
  isUnread: true,
  ...place,
  messageId,
  messageSequence: 1,
  parentMessageId: null,
  messageExcerpt: "mine",
  messageExcerptCut: false,
  messageFileCount: 0,
  emojis: [{ emoji: "👍", count: 2 }],
  reactors: [
    { userId: "user-2", name: "Linus" },
    { userId: "slack:44444444-4444-4444-8444-444444444444", name: "Grace" },
  ],
  totalReactorCount: 2,
  lastReactedAt: "2026-12-07T08:00:00.000Z",
} as const;

const savedReminder = {
  _tag: "InboxSavedReminder",
  itemKey: inboxItemKeyOf("saved_reminder", messageId),
  activityAt: "2026-12-07T07:00:00.000Z",
  isUnread: true,
  ...place,
  savedItemId: "55555555-5555-4555-8555-555555555555",
  messageId,
  sequence: 4,
  parentMessageId: null,
  author: mention.author,
  slackAuthor: null,
  excerpt: "",
  excerptCut: false,
  createdAt: "2026-12-01T10:00:00.000Z",
  fileCount: 0,
  docShared: { docId: "doc-1", title: "Launch plan", role: "view" },
} as const;

describe("the Inbox", () => {
  it("has its paths, with only the query asked for", () => {
    const base = `/api/workspaces/${workspaceId}/inbox`;
    assert.strictEqual(workspaceInboxPath(workspaceId), base);
    assert.strictEqual(workspaceInboxPath(workspaceId, { filter: "all" }), base);
    assert.strictEqual(
      workspaceInboxPath(workspaceId, {
        filter: "reactions",
        unreadsOnly: true,
        limit: 10,
        before: { activityAt: "2026-12-07T08:00:00.123456Z", itemKey: `thread:${messageId}` },
      }),
      `${base}?filter=reactions&unreadsOnly=1&limit=10&beforeActivityAt=2026-12-07T08%3A00%3A00.123456Z&beforeItemKey=thread%3A${messageId}`,
    );
    assert.strictEqual(workspaceInboxReadPath(workspaceId), `${base}/read`);
    assert.strictEqual(workspaceInboxMarkAllReadPath(workspaceId), `${base}/mark-all-read`);
    // Doc comment items only for a build that asks: older builds refuse a page with one.
    assert.strictEqual(
      workspaceInboxPath(workspaceId, { filter: "mentions", includeDocs: true }),
      `${base}?filter=mentions&includeDocs=1`,
    );
    assert.strictEqual(
      workspaceInboxPath(workspaceId, { includeSavedReminders: true }),
      `${base}?includeSavedReminders=1`,
    );
    assert.strictEqual(
      workspaceInboxMarkAllReadPath(workspaceId, { includeSavedReminders: true }),
      `${base}/mark-all-read?includeSavedReminders=1`,
    );
    assert.strictEqual(workspaceInboxPath(workspaceId, { includeDocs: false }), base);
    assert.strictEqual(
      workspaceInboxMarkAllReadPath(workspaceId, { includeDocs: true }),
      `${base}/mark-all-read?includeDocs=1`,
    );
    // Doc public link items are asked for on their own: builds that know only
    // doc comments refuse a page with one.
    assert.strictEqual(
      workspaceInboxPath(workspaceId, { includeDocs: true, includePublicDocLinks: true }),
      `${base}?includeDocs=1&includePublicDocLinks=1`,
    );
    assert.strictEqual(
      workspaceInboxMarkAllReadPath(workspaceId, {
        includeDocs: true,
        includePublicDocLinks: true,
      }),
      `${base}/mark-all-read?includeDocs=1&includePublicDocLinks=1`,
    );
  });

  it("names its filters and keys", () => {
    assert.deepStrictEqual(inboxFilterValues, ["all", "mentions", "threads", "reactions"]);
    assert.isTrue(isInboxFilter("threads"));
    assert.isFalse(isInboxFilter("everything"));
    assert.strictEqual(inboxItemKeyOf("mention", messageId), `mention:${messageId}`);
  });

  it.effect("decodes and encodes a page of every kind of item", () =>
    Effect.gen(function* () {
      const page = {
        _tag: "InboxPage",
        items: [mention, thread, reaction, savedReminder],
        hasMore: true,
        nextBefore: { activityAt: "2026-12-07T08:00:00.000000Z", itemKey: reaction.itemKey },
        unreadCount: 2,
      } as const;
      const decoded = yield* Schema.decodeUnknownEffect(InboxPage)(page);
      const [first, second, third, fourth] = decoded.items;
      assert.isTrue(Predicate.isTagged(first, "InboxMention"));
      assert.isTrue(Predicate.isTagged(second, "InboxThread"));
      assert.isTrue(Predicate.isTagged(third, "InboxReaction"));
      assert.isTrue(Predicate.isTagged(fourth, "InboxSavedReminder"));
      assert.deepStrictEqual(yield* Schema.encodeEffect(InboxPage)(decoded), page);
      // A reaction item names at most `inboxReactorsNamed` people.
      const tooMany = Array.from({ length: inboxReactorsNamed + 1 }, (_, index) => ({
        userId: `user-${index}`,
        name: `Person ${index}`,
      }));
      yield* fails(
        Schema.decodeUnknownEffect(InboxPage)({
          ...page,
          items: [{ ...reaction, reactors: tooMany }],
        }),
      );
      yield* fails(
        Schema.decodeUnknownEffect(InboxPage)({
          ...page,
          items: [{ ...mention, mentionKind: "everyone" }],
        }),
      );
    }),
  );

  it.effect("takes a mark of one item by its kind, channel and message", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(MarkInboxItemReadRequest);
      assert.deepStrictEqual(yield* decode({ kind: "mention", channelId, messageId, extra: 1 }), {
        kind: "mention",
        channelId,
        messageId,
      });
      assert.deepStrictEqual(
        yield* decode({ kind: "thread", channelId, messageId, lastReplySequence: 3 }),
        { kind: "thread", channelId, messageId, lastReplySequence: 3 },
      );
      for (const wrong of [
        {},
        { kind: "note", channelId, messageId },
        { kind: "mention", channelId: "general", messageId },
        { kind: "mention", channelId, messageId: "nope" },
        { kind: "thread", channelId, messageId, lastReplySequence: -1 },
        { kind: "thread", channelId, messageId, lastReplySequence: 1.5 },
      ]) {
        yield* fails(decode(wrong));
      }
      const read = {
        _tag: "InboxItemRead",
        kind: "reaction",
        channelId,
        messageId,
        unreadCount: 0,
      } as const;
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(InboxItemRead)(read), read);
      const all = yield* Schema.decodeUnknownEffect(InboxMarkedAllRead)({
        _tag: "InboxMarkedAllRead",
        markedAllReadAt: "2026-12-07T10:00:00.000Z",
        unreadCount: 0,
      });
      assert.strictEqual(all.unreadCount, 0);
    }),
  );
});
