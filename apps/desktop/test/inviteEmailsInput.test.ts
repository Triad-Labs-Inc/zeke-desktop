import { describe, expect, it } from "vitest";
import {
  addChips,
  chipsProblem,
  hasSeparator,
  invalidEmailsOf,
  isChipKey,
  validEmailsOf,
} from "../src/renderer/lib/inviteEmailsInput.ts";
import {
  expiresInWords,
  hasGuestAccessEnded,
  inviteSummaryLine,
  inviteUsageWord,
  isEmailInvite,
} from "../src/renderer/lib/inviteSummary.ts";

describe("Email chips", () => {
  it("are made at Enter, a comma or a space, and from pasted lists", () => {
    expect(["Enter", ",", " "].every(isChipKey)).toBe(true);
    expect(isChipKey("a")).toBe(false);
    expect(hasSeparator("a@test.invalid\nb@test.invalid")).toBe(true);
    expect(hasSeparator("a@test.invalid")).toBe(false);
  });

  it("split at commas, semicolons, spaces and new lines, normalized and once each", () => {
    const chips = addChips([], " Ada@Test.Invalid,charles@test.invalid;\nada@test.invalid  ");
    expect(chips).toEqual([
      { value: "ada@test.invalid", valid: true },
      { value: "charles@test.invalid", valid: true },
    ]);
    expect(addChips(chips, "CHARLES@test.invalid")).toBe(chips);
    expect(addChips(chips, "  ")).toBe(chips);
  });

  it("keep what is not an address, as typed, marked", () => {
    const chips = addChips([], "ok@test.invalid Not-An-Email nope@ Not-An-Email");
    expect(validEmailsOf(chips)).toEqual(["ok@test.invalid"]);
    expect(invalidEmailsOf(chips)).toEqual(["Not-An-Email", "nope@"]);
  });

  it("say what stops a send", () => {
    expect(chipsProblem([], 50)).toBe("Enter at least one email address.");
    expect(chipsProblem(addChips([], "a b c d e@test.invalid"), 50)).toBe(
      "Check these email addresses: a, b, c and 1 more.",
    );
    const many = addChips([], Array.from({ length: 51 }, (_, i) => `p${i}@test.invalid`).join(" "));
    expect(chipsProblem(many, 50)).toBe("Enter at most 50 email addresses at a time.");
    expect(chipsProblem(many.slice(0, 50), 50)).toBeNull();
  });
});

describe("An invite's summary", () => {
  const base = {
    role: "member",
    expiresAt: "2026-12-04T12:00:00.000Z",
    guestAccessEndsAt: null,
  } as const;

  it("says a member link works many times, and any other once", () => {
    expect(inviteUsageWord(base)).toBe("Multi-use");
    expect(inviteUsageWord({ ...base, role: "guest" })).toBe("Single-use");
    expect(inviteUsageWord({ ...base, role: "admin" })).toBe("Single-use");
    expect(inviteUsageWord({ ...base, forSlackPerson: true })).toBe("Single-use");
    expect(inviteUsageWord({ ...base, email: "a@test.invalid" })).toBe("Single-use");
    expect(inviteUsageWord({ ...base, email: null })).toBe("Multi-use");
  });

  it("counts the days left, rounded up", () => {
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    expect(expiresInWords(base.expiresAt, now)).toBe("Expires in 7 days");
    expect(expiresInWords(base.expiresAt, now + 1000)).toBe("Expires in 7 days");
    expect(expiresInWords(base.expiresAt, Date.parse("2026-12-04T00:00:00.000Z"))).toBe(
      "Expires in 1 day",
    );
    expect(expiresInWords(base.expiresAt, Date.parse("2026-12-05T00:00:00.000Z"))).toBe("Expired");
  });

  it("tells an email invite from a copyable link", () => {
    expect(isEmailInvite({ ...base, email: "a@test.invalid" })).toBe(true);
    expect(isEmailInvite({ ...base, email: null })).toBe(false);
    expect(isEmailInvite(base)).toBe(false);
  });

  it("says a guest link's end date has passed only once it has", () => {
    const guest = {
      ...base,
      role: "guest",
      guestAccessEndsAt: "2026-12-31T12:00:00.000Z",
    } as const;
    expect(hasGuestAccessEnded(base, Date.parse("2030-01-01T00:00:00.000Z"))).toBe(false);
    expect(hasGuestAccessEnded(guest, Date.parse("2026-12-31T11:59:59.000Z"))).toBe(false);
    expect(hasGuestAccessEnded(guest, Date.parse("2026-12-31T12:00:00.000Z"))).toBe(true);
  });

  it("reads in one line, with a guest's end date", () => {
    expect(inviteSummaryLine(base)).toBe("Multi-use · Expires 4 Dec 2026");
    expect(
      inviteSummaryLine({ ...base, role: "guest", guestAccessEndsAt: "2026-12-31T12:00:00.000Z" }),
    ).toBe("Single-use · Expires 4 Dec 2026 · Guest access ends 31 Dec 2026");
  });
});
