import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { namesOf } from "../scripts/generate-slack-emoji.ts";
import { slackEmojiNames } from "../src/slackEmojiNames.ts";

const require = createRequire(import.meta.url);

describe("slackEmojiNames", () => {
  it("is what the script makes from the installed emojibase-data", () => {
    const data = JSON.parse(
      readFileSync(require.resolve("emojibase-data/en/shortcodes/iamcal.json"), "utf8"),
    ) as Record<string, string | ReadonlyArray<string>>;
    expect(slackEmojiNames).toEqual(Object.fromEntries(namesOf(data)));
  });
});
