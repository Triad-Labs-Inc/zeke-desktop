import { assert, describe, it } from "@effect/vitest";
import { DateTime, Option, Schema } from "effect";
import { MessagesView, type MessagesViewEncoded } from "../src/index.ts";

const channel: NonNullable<MessagesViewEncoded["channel"]> = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  status: "loaded",
  messages: [
    {
      id: "30000000-0000-4000-8000-000000000001",
      sequence: 1,
      author: { userId: "ada", name: "Ada" },
      isOwn: true,
      text: "Hello **there**",
      sentAt: "2026-11-27T12:00:00.000Z",
    },
    {
      id: "30000000-0000-4000-8000-000000000002",
      sequence: 2,
      author: null,
      isOwn: false,
      text: "From an account that no longer exists",
      sentAt: "2026-11-27T12:01:00.000Z",
    },
  ],
  hasOlder: false,
  olderStatus: "idle",
  unsent: { text: "Not sent yet", status: "failed", problem: "Zeke could not reach the server." },
};

const view: MessagesViewEncoded = { _tag: "MessagesView", channel, notice: null };

describe("MessagesView", () => {
  it("crosses IPC unchanged, with each date as an ISO string", () => {
    const decoded = Schema.decodeSync(MessagesView)(view);
    const sentAt = decoded.channel?.messages[0]?.sentAt;
    assert.isTrue(sentAt !== undefined && DateTime.isDateTime(sentAt));
    assert.deepStrictEqual(Schema.encodeSync(MessagesView)(decoded), view);
    assert.deepStrictEqual(Schema.decodeSync(MessagesView)({ ...view, channel: null }), {
      _tag: "MessagesView",
      channel: null,
      notice: null,
    });
  });

  it("refuses a status, an older status or an unsent status it does not know", () => {
    const decode = Schema.decodeUnknownOption(MessagesView);
    for (const changed of [
      { ...channel, status: "failed" },
      { ...channel, olderStatus: "done" },
      { ...channel, unsent: { text: "x", status: "queued", problem: null } },
      { ...channel, messages: [{ ...channel.messages[0], sentAt: "yesterday" }] },
    ]) {
      assert.isTrue(Option.isNone(decode({ ...view, channel: changed })));
    }
  });
});
