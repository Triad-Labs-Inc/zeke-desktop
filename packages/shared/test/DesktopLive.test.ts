import { assert, describe, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { LiveView, type LiveViewEncoded } from "../src/index.ts";

const workspace: NonNullable<LiveViewEncoded["workspace"]> = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  connection: "connected",
  presence: [
    { userId: "ada", presence: "online" },
    { userId: "grace", presence: "away" },
    { userId: "linus", presence: "offline" },
  ],
  othersOffline: true,
  typing: { channelId: "20000000-0000-4000-8000-000000000001", userIds: ["grace"] },
};

const view: LiveViewEncoded = { _tag: "LiveView", workspace };

describe("LiveView", () => {
  it("crosses IPC unchanged", () => {
    assert.deepStrictEqual(Schema.decodeSync(LiveView)(view), view);
    const down = {
      ...workspace,
      connection: "reconnecting" as const,
      presence: null,
      typing: null,
    };
    assert.deepStrictEqual(Schema.decodeSync(LiveView)({ ...view, workspace: down }), {
      ...view,
      workspace: down,
    });
    assert.deepStrictEqual(Schema.decodeSync(LiveView)({ ...view, workspace: null }), {
      _tag: "LiveView",
      workspace: null,
    });
  });

  it("refuses a connection status or a presence it does not know", () => {
    const decode = Schema.decodeUnknownOption(LiveView);
    for (const changed of [
      { ...workspace, connection: "down" },
      { ...workspace, presence: [{ userId: "ada", presence: "busy" }] },
      { ...workspace, typing: { channelId: "x", userIds: [1] } },
    ]) {
      assert.isTrue(Option.isNone(decode({ ...view, workspace: changed })));
    }
  });
});
