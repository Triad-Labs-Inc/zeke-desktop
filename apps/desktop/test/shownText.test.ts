import { describe, expect, it } from "vitest";
import { shownFieldsOf, withHiddenShown } from "../src/renderer/lib/shownText.ts";

const startOf = (text: string) => shownFieldsOf({ text })[0]?.start;

describe("text that Zeke did not write", () => {
  it.each([
    ["plain, with\ttabs\nand lines", "plain, with\ttabs\nand lines"],
    ["a\u0000b\u001Bc\u007F", "a[U+0000]b[U+001B]c[U+007F]"],
    ["\u202Eabc\u2066", "[U+202E]abc[U+2066]"],
    ["zero\u200Bwidth\uFEFF\u2060", "zero[U+200B]width[U+FEFF][U+2060]"],
    ["tag\u{E0041}", "tag[U+E0041]"],
    ["over\rwritten", "over[U+000D]written"],
    ["dos\r\nlines", "dos\nlines"],
    ["\uD800", "[U+D800]"],
    ["a\u034Fb\u17B4\u17B5", "a[U+034F]b[U+17B4][U+17B5]"],
    ["\u115F\u1160\u3164\uFFA0\u2800\u180B", "[U+115F][U+1160][U+3164][U+FFA0][U+2800][U+180B]"],
    // Held together by a joiner and a selector, which mean nothing on their own.
    ["👩‍💻 ❤️ 👍🏽", "👩‍💻 ❤️ 👍🏽"],
    ["👨‍👩‍👧‍👦 🏳️‍🌈 🇫🇷 1️⃣ ☺️", "👨‍👩‍👧‍👦 🏳️‍🌈 🇫🇷 1️⃣ ☺️"],
    ["a\u200Db\uFE0F", "a[U+200D]b[U+FE0F]"],
    ["日本語 العربية é", "日本語 العربية é"],
  ])("%j shows as %j", (text, shown) => {
    expect(withHiddenShown(text)).toBe(shown);
  });

  it("shows each kind of value as text, long and nested ones from their start", () => {
    const fields = shownFieldsOf({
      teamId: 7,
      is_urgent: false,
      note: "",
      parent: null,
      long: "word ".repeat(200),
      labels: ["a", "b"],
    });
    expect(fields.map(({ label, text }) => [label, text.slice(0, 12)])).toEqual([
      ["Team id", "7"],
      ["Is urgent", "No"],
      ["Note", "Empty"],
      ["Parent", "Nothing"],
      ["Long", "word word wo"],
      ["Labels", '[\n  "a",\n  "'],
    ]);
    expect(fields.find(({ key }) => key === "long")?.start?.length).toBeLessThan(241);
    expect(fields.find(({ key }) => key === "labels")?.start).toBeNull();
  });

  it("cuts a long text and a long name between characters, and loses none before the cut", () => {
    expect(startOf("one\ntwo\nthree\nfour\nfive")).toBe("one\ntwo\nthree\nfour");
    expect(startOf("x".repeat(500))).toBe("x".repeat(240));
    expect(startOf(`${"x".repeat(239)}😀 and more`)).toBe("x".repeat(239));
    const [field] = shownFieldsOf({ [`Approve this ${"now ".repeat(500)}`]: "a" });
    expect(field?.label).toMatch(/^Approve this now .+…$/);
    expect(field?.label.length).toBeLessThan(62);
  });
});
