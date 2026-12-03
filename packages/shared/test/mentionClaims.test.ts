import { assert, describe, it } from "@effect/vitest";
import {
  mentionClaimsOf,
  mentionsNothing,
  plainMentionText,
  plainMessageText,
  withSlackNamesWritten,
} from "../src/mentionClaims.ts";
import { countedMentions } from "../src/messageMarkdown.ts";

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

describe("withSlackNamesWritten", () => {
  const jonah = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const mentions = {
    people: [
      { userId: "user-ada", name: "Ada" },
      { userId: jonah, name: "Jonah <@user-ada> Park", slack: true as const },
    ],
  };

  it("writes someone only in Slack by name, and leaves every other token", () => {
    assert.strictEqual(
      withSlackNamesWritten(`Ask <@${jonah}> and <@user-ada>`, mentions),
      "Ask @Jonah ‹@user-ada> Park and <@user-ada>",
    );
    // Their name can make no token.
    assert.deepStrictEqual(countedMentions(withSlackNamesWritten(`<@${jonah}>`, mentions)), []);
    // Not in code, and untouched with nobody only in Slack.
    assert.strictEqual(withSlackNamesWritten(`\`<@${jonah}>\``, mentions), `\`<@${jonah}>\``);
    assert.strictEqual(withSlackNamesWritten(`<@${jonah}>`, null), `<@${jonah}>`);
    assert.strictEqual(
      withSlackNamesWritten(`<@${jonah}>`, { people: [{ userId: jonah, name: "Jonah" }] }),
      `<@${jonah}>`,
    );
  });
});
