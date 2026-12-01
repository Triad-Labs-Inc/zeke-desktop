import { describe, expect, it } from "vitest";
import { mentionClaimsOf } from "../src/mentionClaims.ts";
import { countedMentions } from "../src/messageMarkdown.ts";
import { maxMentionedPeople } from "../src/mentionTokens.ts";
import { messageMaxLength } from "../src/messageText.ts";
import {
  convertSlackText,
  emojiOfSlackName,
  type SlackMentioned,
  slackTextToZeke,
  slackUserIdsIn,
} from "../src/slackText.ts";

/** Ada is matched to a member; Dana is only in Slack; anyone else is unknown. */
const people: Record<string, SlackMentioned> = {
  U0000ADA01: { kind: "member", userId: "user-ada" },
  U0000DAN01: { kind: "name", name: "Dana Okafor" },
  U0000ODD01: { kind: "name", name: "<!here> *Odd*" },
};

const convert = (text: string) =>
  slackTextToZeke(text, { person: (slackUserId) => people[slackUserId] });

describe("slackTextToZeke", () => {
  it("keeps plain text and the formatting both share", () => {
    expect(convert("Can someone send me the renewal dates?")).toBe(
      "Can someone send me the renewal dates?",
    );
    expect(convert("*bold* _italic_ ~strike~ `code`")).toBe("*bold* _italic_ ~strike~ `code`");
    expect(convert("line one\nline two")).toBe("line one\nline two");
  });

  it("reads the three entities, and a typed < can never make a token", () => {
    expect(convert("Tom &amp; Jerry")).toBe("Tom & Jerry");
    expect(convert("&gt; a quote")).toBe("> a quote");
    expect(convert("a &lt;!here&gt; b")).toBe("a \\<!here> b");
    expect(countedMentions(convert("a &lt;!here&gt; b"))).toEqual([]);
    expect(convert("a &lt;@user-ada&gt;")).toBe("a \\<@user-ada>");
    expect(countedMentions(convert("a &lt;@user-ada&gt;"))).toEqual([]);
  });

  it("doubles a backslash before punctuation, which Slack shows as typed", () => {
    expect(convert("C:\\*path*")).toBe("C:\\\\*path*");
    expect(convert("a \\ b")).toBe("a \\ b");
  });

  it("turns links into Zeke's links, or their label when the address is refused", () => {
    expect(convert("<https://example.com/a|the page>")).toBe("[the page](https://example.com/a)");
    expect(convert("<https://example.com/a>")).toBe("https://example.com/a");
    expect(convert("<https://example.com/a|https://example.com/a>")).toBe("https://example.com/a");
    expect(convert("<https://example.com/a(1)|odd [label]>")).toBe(
      "[odd \\[label\\]](https://example.com/a%281%29)",
    );
    expect(convert("<mailto:ada@example.com|ada@example.com>")).toBe(
      "[ada@example.com](mailto:ada@example.com)",
    );
    expect(convert("<javascript:alert(1)|click>")).toBe("click");
  });

  it("names members by token, and Slack-only people by name, escaped", () => {
    expect(convert("Hi <@U0000ADA01>!")).toBe("Hi <@user-ada>!");
    expect(countedMentions(convert("Hi <@U0000ADA01>!"))).toHaveLength(1);
    expect(convert("Hi <@U0000DAN01>")).toBe("Hi @Dana Okafor");
    expect(convert("Hi <@U0000ODD01>")).toBe("Hi @\\<!here\\> \\*Odd\\*");
    expect(countedMentions(convert("Hi <@U0000ODD01>"))).toEqual([]);
    expect(convert("Hi <@U0000XXX01|someone.else>")).toBe("Hi @someone.else");
    expect(convert("Hi <@U0000XXX01>")).toBe("Hi @someone");
  });

  it("mentions at most the people a message may name, and names the rest", () => {
    const many: Record<string, SlackMentioned> = {};
    const ids = Array.from({ length: maxMentionedPeople + 2 }, (_, index) => {
      const id = `U${String(index).padStart(8, "0")}`;
      many[id] = { kind: "member", userId: `user-${index}` };
      return id;
    });
    const text = ids.map((id) => `<@${id}>`).join(" ");
    const converted = slackTextToZeke(text, { person: (id) => many[id] });
    expect(new Set(countedMentions(converted).map((token) => JSON.stringify(token))).size).toBe(
      maxMentionedPeople,
    );
  });

  it("reads channels, broadcasts, groups and dates", () => {
    expect(convert("see <#C0000GEN01|general>")).toBe("see #general");
    expect(convert("see <#C0000GEN01>")).toBe("see #channel");
    expect(convert("<!channel> <!here> <!everyone>")).toBe("<!channel> <!here> <!channel>");
    expect(convert("<!here|@here> now")).toBe("<!here> now");
    expect(convert("<!subteam^S0000ENG01|@engineers>")).toBe("@engineers");
    expect(convert("<!date^1392734382^{date_short}|Feb 18, 2014 PST>")).toBe("Feb 18, 2014 PST");
  });

  it("turns standard emoji names into emoji, and leaves custom ones", () => {
    expect(convert("done :tada:")).toBe("done 🎉");
    expect(convert(":+1: :thumbsup:")).toBe("👍 👍");
    expect(convert(":wave::skin-tone-3:")).toBe("👋🏼");
    expect(convert(":party-parrot: and 10:30:45")).toBe(":party-parrot: and 10:30:45");
  });

  it("reads nothing inside code but the entities", () => {
    expect(convert("`<@U0000ADA01> &lt;b&gt; :tada:`")).toBe("`@someone <b> :tada:`");
    expect(convert("`<https://example.com|label>`")).toBe("`label`");
    expect(convert("```const a = 1 &amp;&amp; 2;```")).toBe("```\nconst a = 1 && 2;\n```");
    expect(convert("before ```x``` after")).toBe("before \n```\nx\n```\n after");
    expect(convert("```\nline\n```\nnext")).toBe("```\nline\n```\nnext");
  });

  it("keeps a backtick with no partner as typed", () => {
    expect(convert("a ` b")).toBe("a \\` b");
    expect(convert("```never closed")).toBe("\\`\\`\\`never closed");
  });

  it("cuts a text longer than Zeke takes", () => {
    const converted = convert("a".repeat(messageMaxLength + 50));
    expect(converted).toHaveLength(messageMaxLength);
    expect(converted.endsWith("…")).toBe(true);
  });
});

describe("slackTextToZeke against crafted text", () => {
  const nothing = { userIds: [], channel: false, here: false };

  it("writes a bare link as normalised, so a typed token in its address stays encoded", () => {
    const converted = convert("<https://x.example/&lt;!channel&gt;>");
    expect(converted).toBe("https://x.example/%3C!channel%3E");
    expect(mentionClaimsOf(converted)).toEqual(nothing);
    expect(mentionClaimsOf(convert("<https://x.example/&lt;@user-ada&gt;|label>"))).toEqual(
      nothing,
    );
  });

  it("keeps a typed < plain right after a link, a bare URL or a backslash", () => {
    for (const token of ["&lt;!channel&gt;", "&lt;!here&gt;", "&lt;@user-ada&gt;"]) {
      for (const before of [
        "<https://x.example/a>",
        "https://x.example/a",
        "https://x.example/a\\",
        "<https://x.example/a>\\",
      ]) {
        const result = convertSlackText(`${before}${token}`, { person: () => undefined });
        expect(mentionClaimsOf(result.text)).toEqual(nothing);
        expect(result.reading).toBe("code");
      }
    }
  });

  it("doubles a backslash just before code, so it never escapes the backtick", () => {
    const converted = convert("a\\`&lt;!channel&gt;`");
    expect(converted).toBe("a\\\\`<!channel>`");
    expect(mentionClaimsOf(converted)).toEqual(nothing);
  });

  it("reads \\r as a line break, as Zeke does, so code never spans what Zeke splits", () => {
    expect(mentionClaimsOf(convert("`a\r&lt;!channel&gt;`"))).toEqual(nothing);
    expect(convert("one\r\ntwo")).toBe("one\ntwo");
  });

  it("keeps the mentions Slack's text made", () => {
    expect(mentionClaimsOf(convert("<!everyone> <@U0000ADA01> <!here>"))).toEqual({
      userIds: ["user-ada"],
      channel: true,
      here: true,
    });
  });

  /** A small random generator with a seed, so a failure can be replayed. */
  const random = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };

  const pieces = [
    "<https://x.example/a>",
    "<https://x.example/a|label>",
    "<https://x.example/&lt;!channel&gt;>",
    "https://x.example/b",
    "<mailto:ada@example.com>",
    "&lt;",
    "&gt;",
    "&amp;",
    "&lt;!channel&gt;",
    "&lt;!here&gt;",
    "&lt;@user-ada&gt;",
    "&lt;@user-evil&gt;",
    "<!channel>",
    "<!here>",
    "<!everyone>",
    "<!foo|label>",
    "<@U0000ADA01>",
    "<@U0000DAN01>",
    "<@U0000ODD01>",
    "<#C0000GEN01|general>",
    "\\",
    "`",
    "```",
    "*",
    "_",
    "~",
    "[",
    "]",
    "(",
    ")",
    "<",
    ">",
    "|",
    "!",
    "@",
    "\n",
    "\r",
    "> ",
    "- ",
    " ",
    "a",
    "h",
    ":tada:",
  ];

  it("never claims more than Slack's text mentioned, for any mix of the awkward pieces", () => {
    const next = random(20_261_201);
    for (let round = 0; round < 20_000; round += 1) {
      const length = 1 + Math.floor(next() * 12);
      let text = "";
      for (let index = 0; index < length; index += 1) {
        text += pieces[Math.floor(next() * pieces.length)];
      }
      const result = convertSlackText(text, { person: (slackUserId) => people[slackUserId] });
      const claims = mentionClaimsOf(result.text);
      const context = JSON.stringify(text);
      expect(result.reading, context).toBe("code");
      expect(
        claims.userIds.every((userId) => userId === "user-ada" && text.includes("<@U0000ADA01>")),
        context,
      ).toBe(true);
      expect(
        !claims.channel || text.includes("<!channel>") || text.includes("<!everyone>"),
        context,
      ).toBe(true);
      expect(!claims.here || text.includes("<!here>"), context).toBe(true);
    }
  });
});

describe("slackTextToZeke's edges", () => {
  it("keeps a < with no > as typed", () => {
    expect(convert("a < b")).toBe("a \\< b");
    expect(convert("1 <2")).toBe("1 \\<2");
  });

  it("drops an unknown command, or keeps only its label", () => {
    expect(convert("a <!foo> b")).toBe("a  b");
    expect(convert("a <!foo|the label> b")).toBe("a the label b");
  });

  it("names a member inside bold and italics", () => {
    expect(convert("*hi <@U0000ADA01>*")).toBe("*hi <@user-ada>*");
    expect(convert("_hi <@U0000ADA01>_")).toBe("_hi <@user-ada>_");
    expect(countedMentions(convert("*hi <@U0000ADA01>*"))).toHaveLength(1);
  });

  it("keeps quotes of several lines", () => {
    expect(convert("&gt; one\n&gt; two\nafter")).toBe("> one\n> two\nafter");
  });

  it("drops a skin tone from an emoji that takes none", () => {
    expect(convert(":tada::skin-tone-3:")).toBe("🎉");
  });

  it("cuts Slack's text, never the result, so a cut leaves no fence open or link split", () => {
    const fence = convert(
      `${"a".repeat(messageMaxLength - 20)}\`\`\`${"&lt;!channel&gt;".repeat(10)}\`\`\``,
    );
    expect(fence.length).toBeLessThanOrEqual(messageMaxLength);
    expect(fence.endsWith("…")).toBe(true);
    expect(mentionClaimsOf(fence).channel).toBe(false);
    const inline = convert(`${"a".repeat(messageMaxLength - 8)}\`&lt;!here&gt;\``);
    expect(mentionClaimsOf(inline).here).toBe(false);
    const linkCut = convert(
      `${"a".repeat(messageMaxLength - 10)}<https://x.example/long/address|label>`,
    );
    expect(linkCut.length).toBeLessThanOrEqual(messageMaxLength);
    expect(linkCut).not.toContain("](");
    const tokens = convert("<@U0000ADA01> ".repeat(2000));
    expect(tokens.length).toBeLessThanOrEqual(messageMaxLength);
    expect(tokens.endsWith("…")).toBe(true);
    // Half a token left by the cut is typed text.
    expect(tokens.endsWith("\\<@…")).toBe(true);
    expect(mentionClaimsOf(tokens).userIds).toEqual(["user-ada"]);
  });
});

describe("slackUserIdsIn", () => {
  it("lists each person once, in order", () => {
    expect(slackUserIdsIn("<@U0000ADA01> <@U0000DAN01|dana> <@U0000ADA01> <#C0000GEN01>")).toEqual([
      "U0000ADA01",
      "U0000DAN01",
    ]);
  });
});

describe("emojiOfSlackName", () => {
  it("reads a reaction's name, with a skin tone", () => {
    expect(emojiOfSlackName("thumbsup")).toBe("👍");
    expect(emojiOfSlackName("thumbsup::skin-tone-6")).toBe("👍🏿");
    expect(emojiOfSlackName("heart")).toBe("❤️");
    expect(emojiOfSlackName("eyes")).toBe("👀");
  });

  it("refuses a custom or unknown name", () => {
    expect(emojiOfSlackName("party-parrot")).toBeNull();
    expect(emojiOfSlackName("constructor")).toBeNull();
    expect(emojiOfSlackName("thumbsup::skin-tone-9")).toBe("👍");
    expect(emojiOfSlackName("a::b::c")).toBeNull();
  });
});
