import { describe, expect, it } from "vitest";
import { countedMentions } from "../src/messageMarkdown.ts";
import { maxMentionedPeople } from "../src/mentionTokens.ts";
import { messageMaxLength } from "../src/messageText.ts";
import {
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
    expect(convert("<!date^1392734382^{date_short}|Feb 18, 2014 PST>")).toBe(
      "Feb 18, 2014 PST",
    );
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

describe("slackUserIdsIn", () => {
  it("lists each person once, in order", () => {
    expect(slackUserIdsIn("<@U0000ADA01> <@U0000DAN01|dana> <@U0000ADA01> <#C0000GEN01>")).toEqual(
      ["U0000ADA01", "U0000DAN01"],
    );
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
