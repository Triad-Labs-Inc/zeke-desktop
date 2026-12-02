import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { SlackChannel } from "../src/Slack.ts";
import {
  grantsBotInvites,
  slackBotUsername,
  slackBotUsernameFallback,
  slackBotUsernameMaxLength,
} from "../src/slackBot.ts";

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

describe("the name a bot post carries", () => {
  it("is the member's name as it reads", () => {
    expect(slackBotUsername("Ada Lovelace")).toBe("Ada Lovelace");
    expect(slackBotUsername("José Ñúñez 李雷")).toBe("José Ñúñez 李雷");
    expect(slackBotUsername("Grace 👩‍💻")).toBe("Grace 👩‍💻");
  });

  it("can never carry Slack's formatting: escapes, mentions, broadcasts, links or mrkdwn", () => {
    for (const hostile of [
      "<!channel>",
      "<!here|here>",
      "<@U0000ADA01>",
      "<https://example.com|Click>",
      "Ada &lt;script&gt;",
      "@channel",
      "*bold* _it_ ~gone~ `code`",
      "> quoted",
    ]) {
      const named = slackBotUsername(hostile);
      expect(named).not.toMatch(/[<>&@*_~`]/);
      expect(named.length).toBeGreaterThan(0);
    }
    expect(slackBotUsername("<!channel>")).toBe("\u2039!channel\u203a");
    expect(slackBotUsername("@here")).toBe("\uff20here");
  });

  it("drops controls and invisible marks, and keeps one space between words", () => {
    expect(slackBotUsername("  Ada\n\tLovelace  ")).toBe("Ada Lovelace");
    expect(slackBotUsername("Ad\u200ba\u202e")).toBe("Ada");
    expect(slackBotUsername("\u0000\u200b \n")).toBe(slackBotUsernameFallback);
    // The soft hyphen, the Arabic letter mark, the Mongolian vowel
    // separator and tag characters are invisible too.
    expect(slackBotUsername("Gr\u00ada\u061cce\u180e")).toBe("Grace");
    expect(slackBotUsername("Ada\u{e0041}\u{e007f}")).toBe("Ada");
    // Blank-looking fillers, the combining grapheme joiner and the
    // variation selectors show nothing either.
    expect(slackBotUsername("G\u2800r\u3164a\uffa0c\u115fe\u1160\u034f\ufe0f\u{e0100}")).toBe(
      "Grace",
    );
    // The emoji presentation selector stays after an emoji, and only there.
    expect(slackBotUsername("Ada \u2764\ufe0f")).toBe("Ada \u2764\ufe0f");
    expect(slackBotUsername("\u{1f468}\u200d\u2764\ufe0f\u200d\u{1f468}")).toBe(
      "\u{1f468}\u200d\u2764\ufe0f\u200d\u{1f468}",
    );
    expect(slackBotUsername("A\ufe0fda \u2764\ufe0e")).toBe("Ada \u2764");
    // A joiner at the start joins nothing.
    expect(slackBotUsername("\u200d\u200dGrace")).toBe("Grace");
    // No base character (only combining marks, Khmer inherent vowels, the
    // object replacement character): the fallback name.
    expect(slackBotUsername("\u0301\u0302\u0303")).toBe(slackBotUsernameFallback);
    expect(slackBotUsername("\u17b4\u17b5\ufffc")).toBe(slackBotUsernameFallback);
    expect(slackBotUsername("\u200d \u0301")).toBe(slackBotUsernameFallback);
    // Nothing visible left: the fallback name.
    expect(slackBotUsername("\u3164\u2800\u115f\u200d\ufe0f")).toBe(slackBotUsernameFallback);
    expect(slackBotUsername("")).toBe(slackBotUsernameFallback);
  });

  it("is at most 80 UTF-16 code units (so at most 80 code points), cut between code points", () => {
    expect(slackBotUsernameMaxLength).toBe(80);
    expect(slackBotUsername("a".repeat(200))).toBe("a".repeat(80));
    // Each emoji is two code units: 40 of them fit, never half of one.
    const emoji = slackBotUsername("😀".repeat(100));
    expect(emoji).toHaveLength(80);
    expect(Array.from(emoji)).toHaveLength(40);
    expect(emoji.isWellFormed()).toBe(true);
    const odd = slackBotUsername(`a${"😀".repeat(100)}`);
    expect(odd).toHaveLength(79);
    expect(odd.isWellFormed()).toBe(true);
    // A cut that ends on a joiner leaves none at the end.
    const joined = slackBotUsername(`${"a".repeat(79)}\u200d👩`);
    expect(joined).toBe("a".repeat(79));
    expect(joined.endsWith("\u200d")).toBe(false);
    // A cut that ends on a space leaves none at the end.
    expect(slackBotUsername(`${"b".repeat(79)} c`)).toBe("b".repeat(79));
  });
});
