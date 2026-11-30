import { describe, expect, it } from "vitest";
import { Result, Schema } from "effect";
import { MessageReaction } from "../src/Messages.ts";
import {
  isReactionEmoji,
  isShownEmoji,
  maxReactionEmojiLength,
  reactionEmojiOf,
} from "../src/reactionEmoji.ts";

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
      "\u{1F3FB}", // a skin-tone swatch alone
      "\u{1F3FF}",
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

  it("reads by shape: a form the strict rule refuses, a zero count, more people", () => {
    const reaction = { emoji: "❤️", count: 2, reacted: true, people: [{ userId: "u", name: "U" }] };
    expect(Result.isSuccess(decode(reaction))).toBe(true);
    // Stored by a server whose rules may differ: shown as it is.
    expect(Result.isSuccess(decode({ ...reaction, emoji: "❤" }))).toBe(true);
    expect(Result.isSuccess(decode({ ...reaction, count: 0 }))).toBe(true);
    expect(
      Result.isSuccess(
        decode({
          ...reaction,
          people: Array.from({ length: 11 }, (_, index) => ({ userId: `u${index}`, name: "N" })),
        }),
      ),
    ).toBe(true);
    expect(Result.isFailure(decode({ ...reaction, count: -1 }))).toBe(true);
    expect(Result.isFailure(decode({ ...reaction, count: 1.5 }))).toBe(true);
  });
});

describe("isShownEmoji", () => {
  it("checks only the shape: non-empty, short, no control character or bidi control", () => {
    expect(isShownEmoji("👍")).toBe(true);
    expect(isShownEmoji("\u{1F408}\u200D\u{1F984}")).toBe(true);
    // A tag-sequence flag: its tag characters are format characters too.
    expect(isShownEmoji("🏴󠁧󠁢󠁥󠁮󠁧󠁿")).toBe(true);
    expect(isShownEmoji("👍\u202E")).toBe(false);
    expect(isShownEmoji("\u2067👍")).toBe(false);
    expect(isShownEmoji("👍\u200F")).toBe(false);
    expect(isShownEmoji("❤")).toBe(true);
    expect(isShownEmoji("")).toBe(false);
    expect(isShownEmoji("👍\n")).toBe(false);
    expect(isShownEmoji("\u0000")).toBe(false);
    // A lone surrogate: ill-formed, so it could not even be percent-encoded.
    expect(isShownEmoji("\uD83D")).toBe(false);
    expect(isShownEmoji("👍\uDC4D")).toBe(false);
    expect(isShownEmoji("x".repeat(maxReactionEmojiLength + 1))).toBe(false);
  });
});
