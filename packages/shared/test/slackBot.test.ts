import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { SlackChannel } from "../src/Slack.ts";
import { grantsBotInvites } from "../src/slackBot.ts";

describe("the Zeke Sync bot in linked channels", () => {
  it("lets a person invite it with groups:write.invites or groups:write, nothing else", () => {
    expect(grantsBotInvites("channels:read,groups:write.invites")).toBe(true);
    expect(grantsBotInvites("channels:write, groups:write")).toBe(true);
    expect(grantsBotInvites("channels:read,groups:read,channels:write")).toBe(false);
    expect(grantsBotInvites("")).toBe(false);
  });

  it("reads a tab row with and without the optional bot keys", () => {
    const row = {
      id: "row",
      name: "design",
      isPrivate: false,
      isShared: false,
      isArchived: false,
      memberCount: null,
      link: { id: "link", channel: null, attention: null },
      unlinkedReason: null,
    };
    const decode = Schema.decodeUnknownSync(SlackChannel);
    expect(decode(row).link).not.toHaveProperty("bot");
    const withBot = decode({ ...row, link: { ...row.link, bot: "add-by-hand", canAddBot: true } });
    expect(withBot.link?.bot).toBe("add-by-hand");
    expect(withBot.link?.canAddBot).toBe(true);
    const unknown = Schema.decodeUnknownOption(SlackChannel)({
      ...row,
      link: { ...row.link, bot: "joining" },
    });
    expect(Option.isNone(unknown)).toBe(true);
  });
});
