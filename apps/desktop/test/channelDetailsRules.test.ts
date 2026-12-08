import { describe, expect, it } from "vitest";
import {
  createdDateWords,
  externalCompanyOf,
  matchesMemberSearch,
  memberNeedle,
} from "../src/renderer/lib/channelDetails.ts";

describe("A guest's company", () => {
  it.each([
    ["alan@bletchley.co.uk", "bletchley.co.uk"],
    ["Grace@Navy.MIL", "navy.mil"],
    ["joan@gmail.com", null],
    ["ada@icloud.com", null],
    ["someone@example.com", null],
    ["someone@corp.test", null],
    ["someone@localhost", null],
    ["no-at-sign", null],
  ])("reads %s as %s", (email, company) => {
    expect(externalCompanyOf(email)).toBe(company);
  });
});

describe("The Members tab's search", () => {
  const grace = { name: "Grace Hopper", email: "grace@navy.mil", role: "admin" as const };

  it("matches by name, email or role, ignoring case and spaces around it", () => {
    expect(matchesMemberSearch(grace, memberNeedle("  HOPPER "))).toBe(true);
    expect(matchesMemberSearch(grace, memberNeedle("navy"))).toBe(true);
    expect(matchesMemberSearch(grace, memberNeedle("Admin"))).toBe(true);
    expect(matchesMemberSearch(grace, memberNeedle("guest"))).toBe(false);
  });

  it("matches everyone when the search is blank", () => {
    expect(matchesMemberSearch(grace, memberNeedle("   "))).toBe(true);
  });
});

describe("A channel's creation date", () => {
  it("is null when the server sent none, or one that does not read as a date", () => {
    expect(createdDateWords(undefined)).toBeNull();
    expect(createdDateWords("not a date")).toBeNull();
  });

  it("reads as a long date", () => {
    expect(createdDateWords("2026-11-02T12:00:00.000Z")).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(
        new Date("2026-11-02T12:00:00.000Z"),
      ),
    );
  });
});
