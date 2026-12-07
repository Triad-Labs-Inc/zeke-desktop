import { assert, describe, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import {
  FollowedThreadList,
  SetThreadFollowRequest,
  threadFollowPath,
  workspaceThreadsPath,
} from "../src/index.ts";

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const parentMessageId = "5d4c3b2a-1908-4f7e-8d6c-5b4a39281706";

describe("the thread paths", () => {
  it("follow a thread under its channel, each id in its own segment", () => {
    assert.strictEqual(
      threadFollowPath(workspaceId, channelId, parentMessageId),
      `/api/workspaces/${workspaceId}/channels/${channelId}/threads/${parentMessageId}/follow`,
    );
    assert.strictEqual(
      threadFollowPath("a/b", "c?d", "e#f"),
      "/api/workspaces/a%2Fb/channels/c%3Fd/threads/e%23f/follow",
    );
  });

  it("list the followed threads with only the query asked for", () => {
    const base = `/api/workspaces/${workspaceId}/threads`;
    assert.strictEqual(workspaceThreadsPath(workspaceId), base);
    assert.strictEqual(workspaceThreadsPath(workspaceId, { unreadsOnly: false }), base);
    assert.strictEqual(
      workspaceThreadsPath(workspaceId, {
        unreadsOnly: true,
        limit: 20,
        before: { lastReplyAt: "2026-01-01T00:00:00.123456Z", parentMessageId },
      }),
      `${base}?unreadsOnly=1&limit=20&beforeLastReplyAt=2026-01-01T00%3A00%3A00.123456Z&beforeParentId=${parentMessageId}`,
    );
  });
});

describe("the thread wire contracts", () => {
  it("read a follow request strictly", () => {
    const decode = Schema.decodeUnknownOption(SetThreadFollowRequest);
    assert.isTrue(Option.isSome(decode({ following: true })));
    for (const body of [{}, { following: "true" }, { following: 1 }, null]) {
      assert.isTrue(Option.isNone(decode(body)));
    }
  });

  it("read an empty list and refuse a cursor with a bad parent id", () => {
    const decode = Schema.decodeUnknownOption(FollowedThreadList);
    assert.isTrue(
      Option.isSome(
        decode({
          _tag: "FollowedThreadList",
          threads: [],
          hasMore: false,
          hasUnread: false,
          nextBefore: null,
        }),
      ),
    );
    assert.isTrue(
      Option.isNone(
        decode({
          _tag: "FollowedThreadList",
          threads: [],
          hasMore: true,
          hasUnread: false,
          nextBefore: { lastReplyAt: "2026-01-01T00:00:00.000000Z", parentMessageId: "nope" },
        }),
      ),
    );
  });
});
