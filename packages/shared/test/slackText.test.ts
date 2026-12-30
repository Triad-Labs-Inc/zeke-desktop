import { assert, describe, expect, it } from "vitest";
import { mentionClaimsOf } from "../src/mentionClaims.ts";
import { countedMentions } from "../src/messageMarkdown.ts";
import { maxMentionedPeople } from "../src/mentionTokens.ts";
import { messageMaxLength } from "../src/messageText.ts";
import {
  convertSlackText,
  emojiOfSlackName,
  type SlackMentioned,
  slackTextToZeke,
  slackNameOfEmoji,
  slackUserIdsIn,
  convertZekeText,
  quietSlackBroadcasts,
  slackLengthOf,
  withAgentLineForSlack,
  withoutSlackAgentLine,
  type ZekeMentioned,
  zekeTextToSlack,
} from "../src/slackText.ts";

// The two fuzz tests run 20,000 cases each: about a second here, several
// on CI's two CPUs while the other packages' tests run beside them.
const fuzzTimeout = 30_000;

/** Jonah's Slack person in Zeke: the id a token of someone only in Slack holds. */
const jonahId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

/**
 * Ada is matched to a member; Jonah is only in Slack, known to Zeke; Dana
 * and Odd are only names; anyone else is unknown.
 */
const people: Record<string, SlackMentioned> = {
  U0000ADA01: { kind: "member", userId: "user-ada" },
  U0000JON01: { kind: "slack-person", id: jonahId, name: "Jonah <!here> Park" },
  U0000BAD01: { kind: "slack-person", id: "not-a-uuid", name: "Bad *Id*" },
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

  it("writes someone only in Slack as their Slack person's token, never their name", () => {
    expect(convert("Looping in <@U0000JON01>")).toBe(`Looping in <@${jonahId}>`);
    expect(mentionClaimsOf(convert("Looping in <@U0000JON01>"))).toEqual({
      userIds: [jonahId],
      channel: false,
      here: false,
    });
    // A Slack person's id that is not a UUID is never written as a token.
    expect(convert("Hi <@U0000BAD01>")).toBe("Hi @Bad \\*Id\\*");
    expect(countedMentions(convert("Hi <@U0000BAD01>"))).toEqual([]);
    // Typed, it stays plain.
    expect(countedMentions(convert(`a &lt;@${jonahId}&gt;`))).toEqual([]);
    // Inside code, the name Slack's token carries.
    expect(convert("`<@U0000JON01|jonah>`")).toBe("`@jonah`");
  });

  it("mentions at most the people a message may name, members and Slack people together", () => {
    const mixed: Record<string, SlackMentioned> = {};
    const ids = Array.from({ length: maxMentionedPeople + 2 }, (_, index) => {
      const id = `U${String(index).padStart(8, "0")}`;
      mixed[id] =
        index % 2 === 0
          ? { kind: "member", userId: `user-${index}` }
          : {
              kind: "slack-person",
              id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
              name: `Person ${index}`,
            };
      return id;
    });
    const converted = slackTextToZeke(ids.map((id) => `<@${id}>`).join(" "), {
      person: (id) => mixed[id],
    });
    expect(mentionClaimsOf(converted).userIds).toHaveLength(maxMentionedPeople);
    expect(converted.endsWith("@Person 51")).toBe(true);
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

/** A small random generator with a seed, so a failure can be replayed. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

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
    "<@U0000JON01>",
    "<@U0000BAD01>",
    `&lt;@${jonahId}&gt;`,
    `<@${jonahId}>`,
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

  it(
    "never claims more than Slack's text mentioned, for any mix of the awkward pieces",
    () => {
      const next = random(20_261_201);
      for (let round = 0; round < 2_000; round += 1) {
        const length = 1 + Math.floor(next() * 12);
        let text = "";
        for (let index = 0; index < length; index += 1) {
          text += pieces[Math.floor(next() * pieces.length)];
        }
        const result = convertSlackText(text, { person: (slackUserId) => people[slackUserId] });
        const claims = mentionClaimsOf(result.text);
        const context = JSON.stringify(text);
        assert.strictEqual(result.reading, "code", context);
        assert.isTrue(
          claims.userIds.every(
            (userId) =>
              (userId === "user-ada" && text.includes("<@U0000ADA01>")) ||
              (userId === jonahId && text.includes("<@U0000JON01>")),
          ),
          context,
        );
        assert.isTrue(
          !claims.channel || text.includes("<!channel>") || text.includes("<!everyone>"),
          context,
        );
        assert.isTrue(!claims.here || text.includes("<!here>"), context);
      }
    },
    fuzzTimeout,
  );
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

  it("handles pathological runs of unclosed angle brackets, backticks, and fences in linear time", () => {
    const angles = "<".repeat(20_000);
    const convertedAngles = convert(angles);
    expect(convertedAngles.length).toBeLessThanOrEqual(messageMaxLength);
    expect(convertedAngles.startsWith("\\<\\<\\<")).toBe(true);
    expect(convertedAngles.endsWith("…")).toBe(true);

    const ticks = "`".repeat(20_000);
    const convertedTicks = convert(ticks);
    expect(convertedTicks.length).toBeLessThanOrEqual(messageMaxLength);
    expect(convertedTicks.endsWith("…")).toBe(true);

    const unclosedFences = "```a\n" + "`` ".repeat(2_000);
    const convertedFences = convert(unclosedFences);
    expect(convertedFences.startsWith("\\`\\`\\`a\n")).toBe(true);

    const manyBlocks = "```x```".repeat(400);
    const convertedBlocks = convert(manyBlocks);
    expect(convertedBlocks.startsWith("```\nx\n```\n")).toBe(true);
    expect(convertedBlocks.endsWith("```\nx\n```")).toBe(true);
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

/** What Slack would read as mentions in a Slack text. */
const slackMentionsIn = (slackText: string) => ({
  userIds: slackUserIdsIn(slackText),
  channel: /<!(channel|everyone)(\|[^>]*)?>/.test(slackText),
  here: /<!here(\|[^>]*)?>/.test(slackText),
});

/**
 * Ada is matched to a Slack person; Linus has none; Jonah is only in Slack
 * (a message from Slack names him by his Slack person's id); anyone else
 * is unknown.
 */
const members: Record<string, ZekeMentioned> = {
  "user-ada": { kind: "slack", slackUserId: "U0000ADA01", name: "Ada Lovelace" },
  "user-linus": { kind: "name", name: "Linus <!here> & *Example*" },
  [jonahId]: { kind: "slack", slackUserId: "U0000JON01", name: "Jonah Park" },
};

const toSlack = (text: string) => zekeTextToSlack(text, { person: (userId) => members[userId] });

describe("zekeTextToSlack", () => {
  it("keeps plain text and the formatting both share", () => {
    expect(toSlack("Northwind renewed for two years.")).toBe("Northwind renewed for two years.");
    expect(toSlack("*bold* _italic_ ~strike~ `code`")).toBe("*bold* _italic_ ~strike~ `code`");
    expect(toSlack("**bold** and ~~gone~~")).toBe("*bold* and ~gone~");
    expect(toSlack("line one\nline two")).toBe("line one\nline two");
    expect(toSlack("one\n\ntwo")).toBe("one\n\ntwo");
  });

  it("writes @channel and @here as Slack's broadcast, or as plain text for a plain thread reply", () => {
    expect(toSlack("<!channel> and <!here>")).toBe("<!channel> and <!here>");
    const reply = zekeTextToSlack("<!channel> and <!here> and <@user-ada>", {
      person: (userId) => members[userId],
      broadcast: false,
    });
    expect(reply).toBe("@channel and @here and <@U0000ADA01>");
  });

  it("escapes &, < and >, so typed tokens reach Slack as text", () => {
    expect(toSlack("Tom & Jerry <3 > 2")).toBe("Tom &amp; Jerry &lt;3 &gt; 2");
    expect(toSlack("\\<!channel> and \\<!here>")).toBe("&lt;!channel&gt; and &lt;!here&gt;");
    expect(toSlack("`<!channel>` and `<@user-ada>`")).toBe(
      "`&lt;!channel&gt;` and `&lt;@user-ada&gt;`",
    );
    expect(toSlack("<!everyone> <!subteam^S1|@all>")).toBe(
      "&lt;!everyone&gt; &lt;!subteam^S1|@all&gt;",
    );
    // A Zeke token naming a Slack id names no member Zeke knows: a name.
    expect(toSlack("<@U0000ADA01>")).toBe("@someone");
  });

  it("writes the mentions Zeke counts as Slack's, and anyone without a Slack person by name", () => {
    expect(toSlack("<@user-ada> look, <!channel> and <!here>")).toBe(
      "<@U0000ADA01> look, <!channel> and <!here>",
    );
    expect(toSlack("<@user-linus>")).toBe("@Linus &lt;!here&gt; &amp; *Example*");
    expect(toSlack("<@user-nobody>")).toBe("@someone");
  });

  it("writes someone only in Slack back as Slack's mention of them, never Zeke's id", () => {
    expect(toSlack(`Looping in <@${jonahId}>`)).toBe("Looping in <@U0000JON01>");
    // A Slack person Zeke no longer knows: no id at all reaches Slack.
    expect(toSlack("Hi <@0f0f0f0f-0000-4000-8000-000000000000>")).toBe("Hi @someone");
  });

  it("writes links Zeke takes, and leaves refused ones as typed", () => {
    expect(toSlack("[the page](https://example.com/a)")).toBe("<https://example.com/a|the page>");
    expect(toSlack("see https://example.com/a.")).toBe("see <https://example.com/a>.");
    expect(toSlack("[a|b](https://example.com/x?a=1&b=2|3)")).toBe(
      "<https://example.com/x?a=1&amp;b=2%7C3|a|b>",
    );
    expect(toSlack("[click](javascript:alert(1))")).toBe("[click](javascript:alert(1))");
    expect(toSlack("[<@user-ada>](https://example.com)")).toBe(
      "<https://example.com/|@Ada Lovelace>",
    );
  });

  it("writes a bare domain as the text typed, never as a link token", () => {
    expect(toSlack("see zeke.so and docs.zeke.so/a?b=1&c=2.")).toBe(
      "see zeke.so and docs.zeke.so/a?b=1&amp;c=2.",
    );
    expect(
      convertZekeText("*zeke.so* <@user-ada>", { person: (userId) => members[userId] }),
    ).toEqual({ text: "*zeke.so* <@U0000ADA01>", fallback: false });
  });

  it("writes code blocks, quotes and lists", () => {
    expect(toSlack("```\nlet a = b < c;\n```")).toBe("```\nlet a = b &lt; c;\n```");
    expect(toSlack("> quoted *line*\n> second")).toBe("> quoted *line*\n> second");
    expect(toSlack("- one\n- two")).toBe("• one\n• two");
    expect(toSlack("3. three\n4. four")).toBe("3. three\n4. four");
  });

  it("keeps emoji as they are", () => {
    expect(toSlack("Done 🎉 👍🏽")).toBe("Done 🎉 👍🏽");
  });
});

/** What the Zeke text counts, as the Slack mentions it may make. */
const countedAsSlack = (text: string) => {
  const userIds = new Set<string>();
  let channel = false;
  let here = false;
  for (const { token } of countedMentions(text)) {
    if (token.kind === "person") {
      const found = members[token.userId];
      if (found?.kind === "slack") {
        userIds.add(found.slackUserId);
      }
    } else if (token.kind === "channel") {
      channel = true;
    } else {
      here = true;
    }
  }
  return { userIds, channel, here };
};

describe("zekeTextToSlack against crafted text", () => {
  const pieces = [
    "<@user-ada>",
    "<@user-linus>",
    "<@user-evil>",
    `<@${jonahId}>`,
    "<!channel>",
    "<!here>",
    "<!everyone>",
    "<@U0000ADA01>",
    "<!subteam^S0000ALL1|@all>",
    "&lt;!channel&gt;",
    "&amp;",
    "<",
    ">",
    "&",
    "|",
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
    "[x](https://x.example/<!here>)",
    "https://x.example/a",
    "https://x.example/a|<!here>",
    "[l](https://x.example/b)",
    "> ",
    "- ",
    "1. ",
    "\n",
    "\r",
    " ",
    "word",
    "🎉",
  ];

  it(
    "never makes a Slack mention, nor any other token, that Zeke does not count",
    () => {
      const next = random(20_261_201);
      for (let round = 0; round < 2_000; round += 1) {
        let text = "";
        const length = 1 + Math.floor(next() * 14);
        for (let index = 0; index < length; index += 1) {
          text += pieces[Math.floor(next() * pieces.length)];
        }
        const converted = convertZekeText(text, { person: (userId) => members[userId] });
        // The usual reading holds for every text tried: the fallback is never needed.
        assert(!converted.fallback, `the fallback: ${JSON.stringify(text)}`);
        const slack = converted.text;
        const counted = countedAsSlack(text);
        const made = slackMentionsIn(slack);
        for (const userId of made.userIds) {
          assert(counted.userIds.has(userId), `a person nobody counted: ${JSON.stringify(text)}`);
        }
        assert(!made.channel || counted.channel, `@channel not counted: ${JSON.stringify(text)}`);
        assert(!made.here || counted.here, `@here not counted: ${JSON.stringify(text)}`);
        for (const token of slack.matchAll(/<([^<>]*)>/g)) {
          const inside = token[1] ?? "";
          assert(
            /^@U0000(ADA|JON)01$/.test(inside) ||
              inside === "!channel" ||
              inside === "!here" ||
              /^(https?|mailto):/.test(inside),
            `an unexpected token: ${JSON.stringify(text)}`,
          );
        }
        assert(!/<!(everyone|subteam)/.test(slack), `a broadcast token: ${JSON.stringify(text)}`);
      }
    },
    fuzzTimeout,
  );
});

describe("slackNameOfEmoji", () => {
  it("names an emoji as Slack's reactions take it, the way back of emojiOfSlackName", () => {
    for (const name of [
      "thumbsup",
      "eyes",
      "tada",
      "heart",
      "wave::skin-tone-3",
      "+1::skin-tone-6",
    ]) {
      const emoji = emojiOfSlackName(name);
      assert(emoji !== null, name);
      const back = slackNameOfEmoji(emoji);
      assert(back !== null, name);
      expect(emojiOfSlackName(back)).toBe(emoji);
    }
    expect(slackNameOfEmoji("x")).toBeNull();
  });
});

describe("quietSlackBroadcasts", () => {
  it("writes every broadcast word with a full-width at sign, and leaves the rest", () => {
    expect(quietSlackBroadcasts("@channel and @here, @everyone!")).toBe(
      "\uff20channel and \uff20here, \uff20everyone!",
    );
    expect(quietSlackBroadcasts("(@HERE) @Channel")).toBe("(\uff20HERE) \uff20Channel");
    expect(quietSlackBroadcasts("ada@here.example and @channels and @hereby")).toBe(
      "ada@here.example and @channels and @hereby",
    );
    expect(quietSlackBroadcasts("@ada and <!channel>")).toBe("@ada and <!channel>");
    expect(quietSlackBroadcasts("@here").length).toBe("@here".length);
  });
});

describe("the line that names the agent in Slack", () => {
  it("goes below the text, counts to its length, and comes off again", () => {
    const named = withAgentLineForSlack("Ready &amp; done", "Claude Code");
    assert.strictEqual(named, "Ready &amp; done\nSent by Claude Code, from Zeke");
    assert.strictEqual(slackLengthOf("Ready & done", "Claude Code"), named.length);
    assert.strictEqual(withAgentLineForSlack("Mine", null), "Mine");
    assert.strictEqual(
      withAgentLineForSlack("Hi", "A <!here>"),
      "Hi\nSent by A &lt;!here&gt;, from Zeke",
    );
    assert.strictEqual(
      withoutSlackAgentLine("Ready & done\nSent by Claude Code, from Zeke", "Claude Code"),
      "Ready & done",
    );
    assert.strictEqual(withoutSlackAgentLine("Sent by Codex, from Zeke", "Codex"), "");
  });

  it("notifies nobody, whoever posts it, and stays as long", () => {
    for (const word of ["@channel", "@here", "@Everyone"]) {
      const agent = `Bot ${word}`;
      const named = withAgentLineForSlack("Hi", agent);
      assert.strictEqual(named, `Hi\nSent by Bot \uff20${word.slice(1)}, from Zeke`);
      assert.strictEqual(slackLengthOf("Hi", agent), named.length);
    }
    // The author's own words are theirs to notify with.
    assert.match(withAgentLineForSlack("<!here> now", "Codex"), /^<!here> now\n/);
  });

  it("comes off as Slack gives it back, whatever the name and the text above it", () => {
    const nobody = { person: () => undefined };
    for (const agent of [
      "Claude Code",
      "A <b> & c",
      "A\\b",
      "A `b` c`",
      "A :smile: b",
      "A @here",
      "*A* _b_ ~c~",
      "🤖 A",
    ]) {
      for (const text of ["Hi", "- a\n- b", "> quote", "```\ncode\n```", "Ends in \\"]) {
        const posted = zekeTextToSlack(text, nobody);
        const readBack = slackTextToZeke(withAgentLineForSlack(posted, agent), nobody);
        const alone = slackTextToZeke(posted, nobody);
        assert.strictEqual(withoutSlackAgentLine(readBack, agent), alone, `${agent}: ${text}`);
      }
      const line = slackTextToZeke(withAgentLineForSlack("", agent), nobody);
      assert.strictEqual(withoutSlackAgentLine(line, agent), "", agent);
    }
  });

  it("comes off only where it stands as its own last line, for that agent", () => {
    for (const text of [
      "Sent by Claude Code, from Zeke is what it says",
      "He wrote: Sent by Claude Code, from Zeke",
      "Hi\nSent by Codex, from Zeke",
      "Sent by Claude Code, from Zeke\nand more",
    ]) {
      assert.strictEqual(withoutSlackAgentLine(text, "Claude Code"), text);
    }
  });
});
