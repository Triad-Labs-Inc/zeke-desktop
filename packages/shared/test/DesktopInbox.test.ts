import { assert, describe, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { InboxView, type InboxViewEncoded } from "../src/index.ts";
import { inboxItemKeyOf } from "../src/inboxFilters.ts";

const messageId = "33333333-3333-4333-8333-333333333333";

const workspace: NonNullable<InboxViewEncoded["workspace"]> = {
  accountId: "ada",
  workspaceId: "11111111-1111-4111-8111-111111111111",
  filter: "mentions",
  unreadsOnly: true,
  items: [
    {
      _tag: "InboxMention",
      itemKey: inboxItemKeyOf("mention", messageId),
      activityAt: "2026-12-07T10:00:00.000Z",
      isUnread: true,
      channelId: "22222222-2222-4222-8222-222222222222",
      channelKind: "channel",
      channelName: "general",
      channelVisibility: "public",
      people: [],
      slackPeople: [],
      messageId,
      sequence: 4,
      parentMessageId: null,
      mentionKind: "direct",
      author: { _tag: "Person", userId: "grace", name: "Grace", image: null },
      slackAuthor: null,
      excerpt: "@Ada look",
      excerptCut: false,
      createdAt: "2026-12-07T10:00:00.000Z",
      fileCount: 0,
    },
  ],
  unreadCount: 1,
  hasMore: false,
  loadingMore: false,
  status: "loaded",
  error: null,
  markingAllRead: false,
};

const view: InboxViewEncoded = { _tag: "InboxView", workspace };

describe("InboxView", () => {
  it("crosses IPC unchanged, with a workspace or without", () => {
    const decoded = Schema.decodeSync(InboxView)(view);
    assert.deepStrictEqual(Schema.encodeSync(InboxView)(decoded), view);
    assert.deepStrictEqual(Schema.decodeSync(InboxView)({ _tag: "InboxView", workspace: null }), {
      _tag: "InboxView",
      workspace: null,
    });
  });

  it("refuses a status, a filter or a count it does not know", () => {
    const decode = Schema.decodeUnknownOption(InboxView);
    for (const changed of [
      { ...workspace, status: "busy" },
      { ...workspace, filter: "files" },
      { ...workspace, unreadCount: -1 },
      { ...workspace, unreadCount: 1.5 },
    ]) {
      assert.isTrue(Option.isNone(decode({ ...view, workspace: changed })));
    }
  });
});
