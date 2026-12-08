import { assert, describe, it } from "@effect/vitest";
import {
  hasInviteEmailSeparator,
  isInviteEmail,
  maxInviteEmailLength,
  normalizeInviteEmail,
  parseInviteEmailInput,
  splitInviteEmailInput,
} from "../src/inviteEmails.ts";

describe("inviteEmails", () => {
  it("normalizes addresses by trimming and lowercasing", () => {
    assert.strictEqual(normalizeInviteEmail("  Ada@Example.COM \n"), "ada@example.com");
  });

  it("accepts valid email addresses and rejects malformed ones", () => {
    for (const valid of [
      "ada@example.com",
      "first.last+tag@sub.example.co.uk",
      "user_1@example-domain.org",
      "  Alice@Example.IO  ",
    ]) {
      assert.isTrue(isInviteEmail(valid), `expected valid: ${valid}`);
    }

    for (const invalid of [
      "",
      "   ",
      "not-an-email",
      "@example.com",
      "ada@",
      "ada@localhost",
      "ada@.example.com",
      "ada@example.com.",
      "ada@example..com",
      ".ada@example.com",
      "ada.@example.com",
      "a..b@example.com",
      "ada@example.123",
      "ada@example.c",
      "a b@example.com",
      "ada@exa mple.com",
      "ada\n@example.com",
      "<ada@example.com>",
      "a".repeat(65) + "@example.com",
      "a@" + "b.".repeat(130) + "com",
    ]) {
      assert.isFalse(isInviteEmail(invalid), `expected invalid: ${invalid}`);
    }

    // Exact RFC 5321 maximum length (254) passes; 255 fails.
    const label63 = "a".repeat(63);
    const domain = `${label63}.${label63}.${label63}.example.com`;
    const localLen = maxInviteEmailLength - 1 - domain.length;
    assert.isTrue(isInviteEmail(`${"u".repeat(localLen)}@${domain}`));
    assert.isFalse(isInviteEmail(`${"u".repeat(localLen + 1)}@${domain}`));
  });

  it("splits comma, semicolon, space and newline lists and deduplicates preserving order", () => {
    const parsed = parseInviteEmailInput(
      "  Alice@Example.com, bob@example.com;\nALICE@example.com  not-an-email   carol@test.io\nbad@  not-an-email",
    );
    assert.deepStrictEqual(parsed, {
      emails: ["alice@example.com", "bob@example.com", "carol@test.io"],
      invalid: ["not-an-email", "bad@"],
    });
  });

  it("splits typed text into its pieces, as typed, and tells a separator", () => {
    assert.deepStrictEqual(splitInviteEmailInput(" Ada@x.io,,bob;\n not-one "), [
      "Ada@x.io",
      "bob",
      "not-one",
    ]);
    assert.deepStrictEqual(splitInviteEmailInput(" ,; \n"), []);
    assert.isTrue(hasInviteEmailSeparator("a@x.io b@x.io"));
    assert.isTrue(hasInviteEmailSeparator("a@x.io;"));
    assert.isFalse(hasInviteEmailSeparator("a@x.io"));
  });

  it("returns empty lists for whitespace-only input", () => {
    assert.deepStrictEqual(parseInviteEmailInput("  , ;\n\t "), { emails: [], invalid: [] });
  });
});
