import { describe, expect, it } from "vitest";
import { spaceLetter } from "../src/spaceLetter.ts";

describe("a Space's letter", () => {
  it.each([
    ["Side project", "S"],
    ["design crit", "D"],
    ["2027 budget", "2"],
    ["  Q1 planning", "Q"],
    ["#launch", "L"],
    ["“Quoted” plans", "Q"],
    ["\u200Fעברית", "ע"],
    ["مشروع", "م"],
    ["проект", "П"],
    ["日本語", "日"],
    ["한국", "한"],
    // Typed in parts, as macOS names files.
    ["\u1112\u1161\u11ABguk", "한"],
    ["e\u0301lan", "É"],
    ["q\u0307 plans", "Q\u0307"],
    ["हिन्दी", "हि"],
    ["श्री", "श्री"],
    ["กำลัง", "กำ"],
    ["ກຳ", "ກຳ"],
    // Its capital would be two letters.
    ["ßeta", "ß"],
    ["🚀 Launch", "🚀"],
    ["❤️ Care", "❤️"],
    ["👍🏽 Approved", "👍🏽"],
    ["👩‍👩‍👧‍👦 Family", "👩‍👩‍👧‍👦"],
    ["👩🏽‍💻 Engineering", "👩🏽‍💻"],
    ["🏳️‍🌈 Pride", "🏳️‍🌈"],
    ["🇫🇷🇩🇪 Europe", "🇫🇷"],
    ["🏴󠁧󠁢󠁳󠁣󠁴󠁿 Scotland", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
    ["1️⃣ First", "1️⃣"],
    ["#️⃣ Launch", "#️⃣"],
  ])("draws %j as %j", (name, letter) => {
    expect(spaceLetter(name)).toBe(letter);
    // Never part of what a person sees as one sign.
    const segments = new Intl.Segmenter("en", { granularity: "grapheme" }).segment(letter);
    expect(Array.from(segments)).toHaveLength(1);
  });

  // Apart from the list above: `Intl.Segmenter` keeps this sign whole only since Unicode 17.
  it("keeps a Khmer sign whole", () => {
    expect(spaceLetter("ខ្មែរ")).toBe("ខ្មែ");
  });

  it.each(["", "   ", "—", "!?", "\u0301"])("has none for %j", (name) => {
    expect(spaceLetter(name)).toBeNull();
  });
});
