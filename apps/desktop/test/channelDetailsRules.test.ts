import { describe, expect, it } from "vitest";
import { createdDateWords } from "../src/renderer/lib/channelDetails.ts";
import { externalCompanyOf } from "../src/renderer/lib/externalCompany.ts";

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
