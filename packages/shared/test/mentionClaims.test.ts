import { assert, describe, it } from "@effect/vitest";
import {
  mentionClaimsOf,
  mentionsNothing,
  plainMentionText,
  plainMessageText,
  noSlackNames,
  slackNamesOf,
  writtenExcerptOf,
} from "../src/mentionClaims.ts";
import { countedMentions } from "../src/messageMarkdown.ts";
import { excerptOf } from "../src/messageText.ts";

/** Where a token counts: the one rule the server, the text box and the window share. */

describe("mentionClaimsOf", () => {
  it("claims each person once, and the broadcasts", () => {
    assert.deepStrictEqual(mentionClaimsOf("<@b> <@a> <@b> <!channel>"), {
      userIds: ["b", "a"],
      channel: true,
      here: false,
    });
    assert.isTrue(mentionsNothing(mentionClaimsOf("no tokens, just @words")));
  });

  it("claims nothing in a code span, a code block, after a backslash or in a refused link", () => {
    for (const text of [
      "`<!here>`",
      "``a <@x> b``",
      "```\n<!channel>\n```",
      "```js\n<@x>",
      "\\<!channel>",
      "\\<@x>",
      "[<@x>](javascript:alert(1))",
    ]) {
      assert.isTrue(mentionsNothing(mentionClaimsOf(text)), text);
    }
    // ... but in emphasis, a link's label and after an escaped backslash, yes.
    assert.deepStrictEqual(
      mentionClaimsOf("**<@x>** [<!here>](https://example.com) \\\\<!channel>"),
      {
        userIds: ["x"],
        channel: true,
        here: true,
      },
    );
  });

  it("claims tokens in quotes, lists and strikethrough, as it did when those were plain text", () => {
    assert.deepStrictEqual(mentionClaimsOf("> <@q>\n- <@b>\n1. <!here>\n~<@s>~ ~~<!channel>~~"), {
      userIds: ["q", "b", "s"],
      channel: true,
      here: true,
    });
    for (const text of ["> `<@x>`", "- \\<@x>", "1. [<@x>](javascript:alert(1))"]) {
      assert.isTrue(mentionsNothing(mentionClaimsOf(text)), text);
    }
  });

  it("claims tokens inside *bold*, _italic_ and both nested, and beside markers that stay plain", () => {
    assert.deepStrictEqual(
      mentionClaimsOf("*<@b>* _<@i>_ *_<@n>_* _*<!here>*_ a*<@w>*b 2*<!channel>*3"),
      { userIds: ["b", "i", "n", "w"], channel: true, here: true },
    );
  });

  it("says where each counted token is, line breaks read as \\n", () => {
    assert.deepStrictEqual(countedMentions("a\r\n<!here> `<@x>`"), [
      { token: { kind: "here" }, start: 2, end: 9 },
    ]);
  });
});

describe("plainMentionText", () => {
  it("writes counted tokens as words, leaves code as typed, and drops a token cut in half", () => {
    const names = new Map([["a", "Ada"]]);
    assert.strictEqual(
      plainMentionText("<@a> <@z> <!channel> <!here> `<@a>` <@ab", (id) => names.get(id)),
      "@Ada @unknown @channel @here `<@a>` ",
    );
  });
});

describe("plainMessageText", () => {
  const names = new Map([["a", "Ada"]]);
  const plain = (text: string) => plainMessageText(text, (id) => names.get(id));

  it("leaves the markers out and keeps what they mark", () => {
    assert.strictEqual(
      plain("*bold* **bold** _it_ *_both_* ~gone~ `code` [label](https://zeke.example)"),
      "bold bold it both gone code label",
    );
    assert.strictEqual(plain("```\n**not bold**\n```"), "**not bold**");
    assert.strictEqual(plain("> one\n> two"), "one\ntwo");
    assert.strictEqual(plain("- a\n- b"), "• a\n• b");
    assert.strictEqual(plain("3. c\n9. d"), "3. c\n4. d");
    assert.strictEqual(plain("intro\n- a\noutro"), "intro\n• a\noutro");
  });

  it("keeps one blank line where the text had one or more between blocks", () => {
    assert.strictEqual(
      plain("one\n\n\n- a\n\n- b\n```\nx\n```\n\nlast"),
      "one\n\n• a\n\n• b\nx\n\nlast",
    );
    assert.strictEqual(plain("para one\n\npara two"), "para one\n\npara two");
  });

  it("writes mentions as words, and leaves what is not formatting as typed", () => {
    assert.strictEqual(plain("<@a> <@z> **<!channel>** <!here>"), "@Ada @unknown @channel @here");
    assert.strictEqual(
      plain("<b>hi</b> [x](javascript:alert(1)) `<@a>`"),
      "<b>hi</b> [x](javascript:alert(1)) <@a>",
    );
    assert.strictEqual(plain("\\*not bold\\* 2*3*4"), "*not bold* 2*3*4");
  });
});

/** What the window reads of an excerpt: its tokens that count. */
const tokens = (text: string) => countedMentions(text).map((found) => found.token);

describe("writtenExcerptOf", () => {
  const jonah = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const member = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
  const names = new Map([[jonah, "Jonah Park"]]);
  const excerpt = (text: string, slackNames: ReadonlyMap<string, string> = names) =>
    writtenExcerptOf(text, slackNames).excerpt;

  it("cuts as the server cuts, then writes someone only in Slack by name, leaving every other token", () => {
    assert.deepStrictEqual(writtenExcerptOf(`Ask <@${jonah}> and <@user-ada>`, names), {
      excerpt: "Ask @Jonah Park and <@user-ada>",
      cut: false,
    });
    // Cut on the parent's own text, whatever the names' length.
    const long = `${"x".repeat(70)} <@${jonah}>`;
    assert.deepStrictEqual(writtenExcerptOf(long, names), {
      ...excerptOf(long),
      excerpt: `${"x".repeat(70)} `,
    });
    assert.isTrue(writtenExcerptOf(`<@${jonah}> ${"y".repeat(80)}`, names).cut);
    assert.isTrue(excerpt(`<@${jonah}> ${"y".repeat(80)}`).startsWith("@Jonah Park y"));
  });

  it("drops a token the cut left half written, so no part of an id shows", () => {
    const text = `${"x".repeat(75)} <@${jonah}>`;
    assert.strictEqual(excerpt(text), `${"x".repeat(75)} `);
    assert.notInclude(excerpt(`${"x".repeat(70)}<@${jonah}>`), "0a1b");
  });

  it("is excerptOf's exactly with nobody only in Slack", () => {
    for (const text of [`<@${jonah}>`, `${"x".repeat(79)}<@user-ada>`, "plain"]) {
      assert.deepStrictEqual(writtenExcerptOf(text, noSlackNames), excerptOf(text));
    }
    assert.strictEqual(excerpt(`\`<@${jonah}>\``), `\`<@${jonah}>\``);
  });

  it("writes a name that can never make a token or change how its neighbours read", () => {
    // A `<` before the token: its `@` is escaped, so no `<@id>` forms.
    const asMember = new Map([[jonah, member]]);
    assert.deepStrictEqual(tokens(excerpt(`<<@${jonah}>>`, asMember)), []);
    assert.strictEqual(excerpt(`<<@${jonah}>>`, asMember), `<\\@${member}>`);
    // A name ending in a backslash never escapes what follows.
    const slash = new Map([[jonah, "Jonah\\"]]);
    assert.deepStrictEqual(tokens(excerpt(`<@${jonah}><@user-ada>`, slash)), [
      { kind: "person", userId: "user-ada" },
    ]);
    // Tokens, code and links in a name stay words.
    const hostile = new Map([[jonah, "<@user-ada> `<!here>` [x](https://x.example)"]]);
    assert.deepStrictEqual(tokens(excerpt(`<@${jonah}> <!channel>`, hostile)), [
      { kind: "channel" },
    ]);
  });
});

describe("slackNamesOf", () => {
  it("reads the Slack names of the people only in Slack", () => {
    const names = slackNamesOf({
      people: [
        { userId: "user-ada", name: "Ada" },
        { userId: "jonah", name: "Jonah", slack: true },
      ],
    });
    assert.deepStrictEqual([...names], [["jonah", "Jonah"]]);
    assert.strictEqual(slackNamesOf(null), noSlackNames);
  });
});
