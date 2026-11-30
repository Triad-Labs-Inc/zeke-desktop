import { isReactionEmoji, reactionEmojiOf } from "@zeke/shared/reactionEmoji";
import emojibase from "emojibase-data/en/data.json" with { type: "json" };
import { describe, expect, it } from "vitest";
import { loadEmojiData } from "../src/renderer/lib/emojiData.ts";

/**
 * The reaction emoji rule (`reactionEmoji.ts` in `@zeke/shared`) against
 * Emojibase's whole list, which only this package has: every RGI emoji is
 * its own canonical form, and every emoji the window's picker offers is
 * one the server takes as it is.
 */

const rgiEmoji = /^\p{RGI_Emoji}$/v;
const swatch = /^\p{Emoji_Modifier}$/u;

const all = emojibase.flatMap((entry) => [
  entry.emoji,
  ...("skins" in entry && Array.isArray(entry.skins)
    ? entry.skins.map((skin: { readonly emoji: string }) => skin.emoji)
    : []),
]);

describe("the reaction emoji rule against Emojibase", () => {
  it("keeps every RGI emoji but a lone swatch as it is, skin tones included, and takes each without FE0F", () => {
    const rgi = all.filter((emoji) => rgiEmoji.test(emoji) && !swatch.test(emoji));
    expect(rgi.length).toBeGreaterThan(3_500);
    for (const emoji of rgi) {
      expect(reactionEmojiOf(emoji)).toBe(emoji);
      expect(reactionEmojiOf(emoji.replaceAll("️", ""))).toBe(emoji);
    }
  });

  it("refuses the five skin-tone swatches alone, which RGI lists and the picker leaves out", () => {
    const swatches = all.filter((emoji) => swatch.test(emoji));
    expect(swatches).toHaveLength(5);
    for (const emoji of swatches) {
      expect(reactionEmojiOf(emoji)).toBeNull();
    }
  });

  it("is met by every emoji the picker offers, and its skin tones", async () => {
    const data = await loadEmojiData();
    for (const entry of data.emojis) {
      expect(isReactionEmoji(entry.emoji)).toBe(true);
      for (const toned of Object.values(entry.skins ?? {})) {
        expect(isReactionEmoji(toned)).toBe(true);
      }
    }
  });
});
