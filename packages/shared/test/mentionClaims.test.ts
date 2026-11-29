import { assert, describe, it } from "@effect/vitest";
import { mentionClaimsOf, mentionsNothing, plainMentionText } from "../src/mentionClaims.ts";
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
