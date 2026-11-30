import { describe, expect, it } from "vitest";
import { Result, Schema } from "effect";
import { MessageReaction } from "../src/Messages.ts";
import { isReactionEmoji, maxReactionEmojiLength, reactionEmojiOf } from "../src/reactionEmoji.ts";

/**
 * The reaction emoji rule. Every RGI emoji being its own canonical form is
 * checked against Emojibase's whole list in the desktop app's tests
 * (`apps/desktop/test/reactionEmoji.test.ts`), where that data is.
 */
describe("reactionEmojiOf", () => {
  it("takes one emoji of every shape", () => {
    for (const emoji of [
      "👍",
      "🎉",
      "✅",
      "👍🏽", // a skin tone
      "✌🏽", // text-default, with a skin tone: no FE0F before it
      "🇫🇷", // a flag
      "🏴󠁧󠁢󠁥󠁮󠁧󠁿", // a tag-sequence flag
      "1️⃣", // a keycap
      "👨‍👩‍👧", // a ZWJ family
      "🏳️‍🌈", // a ZWJ sequence with a text-default part
      "❤️",
      "👩🏻‍🤝‍👨🏿", // two skin tones in one sequence
    ]) {
      expect(reactionEmojiOf(emoji)).toBe(emoji);
      expect(isReactionEmoji(emoji)).toBe(true);
    }
  });

  it("keeps the fully qualified form, so the same heart from two pickers is one", () => {
    expect(reactionEmojiOf("❤")).toBe("❤️");
    expect(reactionEmojiOf("❤️")).toBe("❤️");
    expect(reactionEmojiOf("1⃣")).toBe("1️⃣");
    expect(reactionEmojiOf("🏳‍🌈")).toBe("🏳️‍🌈");
    expect(reactionEmojiOf("✌️🏽")).toBe("✌🏽");
    expect(reactionEmojiOf("👍️")).toBe("👍");
    expect(isReactionEmoji("❤")).toBe(false);
  });

  it("keeps two skin tones apart", () => {
    expect(reactionEmojiOf("👍🏻")).not.toBe(reactionEmojiOf("👍🏿"));
    expect(reactionEmojiOf("👍")).not.toBe(reactionEmojiOf("👍🏽"));
  });

  it("refuses anything but exactly one emoji", () => {
    for (const value of [
      "",
      "a",
      "1",
      "#",
      "ok",
      "👍👍",
      "👍 ",
      " 👍",
      "👍a",
      "🇫", // half a flag
      "\u200D",
      "\uFE0F",
      "\uD83D", // a lone surrogate
      "<script>",
      "👍".repeat(20),
      "x".repeat(10_000),
    ]) {
      expect(reactionEmojiOf(value)).toBeNull();
    }
  });

  it("refuses a string past the length cap before reading it", () => {
    expect(reactionEmojiOf("️".repeat(maxReactionEmojiLength) + "👍")).toBeNull();
  });
});

describe("MessageReaction", () => {
  const decode = Schema.decodeUnknownResult(MessageReaction);

  it("reads a reaction and refuses an emoji not in canonical form", () => {
    const reaction = { emoji: "❤️", count: 2, reacted: true, people: [{ userId: "u", name: "U" }] };
    expect(Result.isSuccess(decode(reaction))).toBe(true);
    expect(Result.isFailure(decode({ ...reaction, emoji: "❤" }))).toBe(true);
    expect(Result.isFailure(decode({ ...reaction, count: 0 }))).toBe(true);
    expect(
      Result.isFailure(
        decode({
          ...reaction,
          people: Array.from({ length: 11 }, (_, index) => ({ userId: `u${index}`, name: "N" })),
        }),
      ),
    ).toBe(true);
  });
});
