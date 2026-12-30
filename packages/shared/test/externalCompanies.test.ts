import { describe, expect, it } from "vitest";
import { companiesSharing } from "../src/externalCompanies.ts";

const invite = (recipientEmail: string, status = "accepted") => ({ recipientEmail, status });

describe("the companies that share a channel", () => {
  it("takes an invited company from its domain, once", () => {
    expect(companiesSharing([], [invite("ana@acme.com", "pending")])).toEqual({
      companies: ["acme.com"],
      hasUnnamed: false,
    });
    expect(companiesSharing(["Acme Design"], [invite("ana@acme.com")])).toEqual({
      companies: ["Acme Design"],
      hasUnnamed: false,
    });
    expect(companiesSharing(["Northwind"], [invite("ana@acme.com")]).companies).toEqual([
      "Northwind",
      "acme.com",
    ]);
  });

  it("says when an invited one has no name", () => {
    const personal = "ana@gmail.com";
    expect(companiesSharing([], [invite(personal)]).hasUnnamed).toBe(true);
    expect(companiesSharing(["Northwind"], [invite(personal)]).hasUnnamed).toBe(false);
    expect(companiesSharing(["Northwind"], [invite(personal, "pending")]).hasUnnamed).toBe(true);
  });
});
