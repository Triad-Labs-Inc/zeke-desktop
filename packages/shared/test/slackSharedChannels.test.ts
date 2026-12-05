import { assert, describe, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import {
  CreateSlackSharedChannelRequest,
  SetSlackSharedChannelsRequest,
  StartSlackConnectRequest,
  workspaceSlackSharedChannelsPath,
} from "../src/Slack.ts";
import {
  grantsBotChannelCreate,
  grantsSharedChannelBotScopes,
  grantsSharedChannelInvite,
  grantsUserChannelCreate,
  slackSharedChannelBotScopes,
  slackSharedInviteStatuses,
} from "../src/slackSharedChannels.ts";

describe("slackSharedChannels helpers and schemas", () => {
  it("checks bot and user scopes for Slack Connect shared channels", () => {
    assert.deepStrictEqual(slackSharedChannelBotScopes, [
      "conversations.connect:write",
      "conversations.connect:manage",
      "channels:manage",
      "groups:write",
    ]);
    assert.deepStrictEqual(slackSharedInviteStatuses, ["pending", "accepted", "declined"]);

    const allBot = slackSharedChannelBotScopes.join(",");
    assert.isTrue(grantsSharedChannelInvite(allBot));
    assert.isTrue(grantsSharedChannelBotScopes(allBot));
    assert.isTrue(grantsBotChannelCreate(allBot, "private"));
    assert.isTrue(grantsBotChannelCreate(allBot, "public"));

    assert.isTrue(grantsSharedChannelInvite("chat:write, conversations.connect:write"));
    assert.isFalse(grantsSharedChannelBotScopes("chat:write,conversations.connect:write"));
    assert.isFalse(grantsBotChannelCreate("conversations.connect:write,groups:write", "public"));
    assert.isTrue(grantsBotChannelCreate("conversations.connect:write,groups:write", "private"));
    assert.isFalse(
      grantsBotChannelCreate("conversations.connect:write,channels:manage", "private"),
    );
    assert.isTrue(grantsBotChannelCreate("conversations.connect:write,channels:manage", "public"));

    assert.isTrue(grantsUserChannelCreate("channels:read,groups:write", "private"));
    assert.isFalse(grantsUserChannelCreate("channels:read,groups:write", "public"));
    assert.isTrue(grantsUserChannelCreate("channels:read,channels:write", "public"));
    assert.isFalse(grantsUserChannelCreate("channels:read,channels:write", "private"));
  });

  it("builds route path and validates shared channel requests", () => {
    assert.strictEqual(
      workspaceSlackSharedChannelsPath("ws-1"),
      "/api/workspaces/ws-1/slack/shared-channels",
    );

    const decodeCreate = Schema.decodeUnknownOption(CreateSlackSharedChannelRequest);
    const minimal = decodeCreate({
      name: "partner-acme",
      recipientEmail: "  Alice@Partner.Example.Invalid  ",
    });
    assert.isTrue(Option.isSome(minimal));
    if (Option.isSome(minimal)) {
      assert.strictEqual(minimal.value.name, "partner-acme");
      assert.strictEqual(minimal.value.visibility, undefined);
      assert.strictEqual(minimal.value.recipientEmail, "Alice@Partner.Example.Invalid");
    }

    assert.isTrue(Option.isNone(decodeCreate({ name: "Bad Name", recipientEmail: "a@b.invalid" })));
    assert.isTrue(
      Option.isNone(decodeCreate({ name: "partner-acme", recipientEmail: "not-an-email" })),
    );
    assert.isTrue(
      Option.isSome(Schema.decodeUnknownOption(SetSlackSharedChannelsRequest)({ enabled: true })),
    );
    assert.isTrue(
      Option.isSome(
        Schema.decodeUnknownOption(StartSlackConnectRequest)({
          purpose: "workspace",
          desktopBuild: "installed",
          sharedChannels: true,
        }),
      ),
    );
  });
});
