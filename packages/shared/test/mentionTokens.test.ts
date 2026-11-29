import { assert, describe, it } from "@effect/vitest";
import {
  channelToken,
  hereToken,
  maxMentionedPeople,
  personToken,
  tokenAt,
} from "../src/mentionTokens.ts";

describe("mention tokens", () => {
  it("are Slack's shapes, and read back", () => {
    assert.strictEqual(personToken("Ab3_x-9"), "<@Ab3_x-9>");
    assert.strictEqual(channelToken, "<!channel>");
    assert.strictEqual(hereToken, "<!here>");
    assert.strictEqual(maxMentionedPeople, 50);
    assert.deepStrictEqual(tokenAt("hi <@ada>!", 3), {
      token: { kind: "person", userId: "ada" },
      end: 9,
    });
    assert.deepStrictEqual(tokenAt("<!channel>", 0), { token: { kind: "channel" }, end: 10 });
    assert.deepStrictEqual(tokenAt("<!here>", 0), { token: { kind: "here" }, end: 7 });
  });

  it("leave everything else plain: empty or odd ids, unclosed tokens, other words", () => {
    for (const text of ["<@>", "<@ada", "<@a da>", "<@ada!>", "<!everyone>", "<b>", "<", "@ada"]) {
      assert.isUndefined(tokenAt(text, 0), text);
    }
    // An id longer than 64 characters is no token.
    assert.isUndefined(tokenAt(`<@${"a".repeat(65)}>`, 0));
    assert.isDefined(tokenAt(`<@${"a".repeat(64)}>`, 0));
  });
});
