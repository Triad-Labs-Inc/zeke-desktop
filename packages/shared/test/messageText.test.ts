import { assert, describe, it } from "@effect/vitest";
import { formatCharacterCount, messageMaxLength, messageTextProblem } from "../src/messageText.ts";

describe("messageTextProblem", () => {
  it("accepts any text with something visible, exactly as typed, up to the limit", () => {
    assert.strictEqual(messageMaxLength, 10_000);
    for (const text of [
      "a",
      "  hello  ",
      "\n\nline\n",
      "**bold** and `code`\n\n- a list",
      "👋🏽 café",
      "x".repeat(messageMaxLength),
      // 2,500 emoji of two code units each: exactly the limit.
      "😀".repeat(messageMaxLength / 2),
    ]) {
      assert.isUndefined(messageTextProblem(text), JSON.stringify(text.slice(0, 20)));
    }
  });

  it("calls an empty or whitespace-only text empty", () => {
    for (const text of ["", " ", "\n\t ", "  ", "﻿"]) {
      assert.strictEqual(messageTextProblem(text), "empty", JSON.stringify(text));
    }
  });

  it("counts length in UTF-16 code units", () => {
    assert.strictEqual(messageTextProblem("x".repeat(messageMaxLength + 1)), "too-long");
    // One emoji too many: 10,002 code units.
    assert.strictEqual(messageTextProblem("😀".repeat(messageMaxLength / 2 + 1)), "too-long");
    // 9,999 letters and one emoji: 10,001 code units.
    assert.strictEqual(messageTextProblem(`${"x".repeat(messageMaxLength - 1)}😀`), "too-long");
  });

  it("refuses what Postgres cannot store unchanged: NUL and lone surrogates", () => {
    for (const text of ["a\u0000b", "\u0000", "a\ud800b", "\udc00", "end\ud83d"]) {
      assert.strictEqual(messageTextProblem(text), "not-storable", JSON.stringify(text));
    }
  });
});

describe("formatCharacterCount", () => {
  it("writes a count with a comma between thousands, whatever the locale", () => {
    assert.strictEqual(formatCharacterCount(messageMaxLength), "10,000");
    assert.strictEqual(formatCharacterCount(0), "0");
    assert.strictEqual(formatCharacterCount(999), "999");
    assert.strictEqual(formatCharacterCount(1_000), "1,000");
    assert.strictEqual(formatCharacterCount(1_234_567), "1,234,567");
  });
});
