import { describe, expect, it } from "vitest";
import { fileLikeTopLevelDomains, isLinkedTopLevelDomain } from "../src/messageMarkdown.ts";
import { topLevelDomains, topLevelDomainsVersion } from "../src/topLevelDomains.ts";

describe("topLevelDomains", () => {
  it("is IANA's list: lowercase ASCII, sorted, without repeats", () => {
    expect(topLevelDomainsVersion).toMatch(/^\d{10}$/);
    expect(topLevelDomains.length).toBeGreaterThan(1_000);
    for (const domain of topLevelDomains) {
      expect(domain).toMatch(/^[a-z0-9-]+$/);
    }
    expect(topLevelDomains.toSorted()).toEqual(topLevelDomains);
    expect(new Set(topLevelDomains).size).toBe(topLevelDomains.length);
    expect(topLevelDomains).toEqual(expect.arrayContaining(["com", "so", "io", "xn--p1ai"]));
  });

  it("links every domain on it but those that read as file names, in any case", () => {
    expect([...fileLikeTopLevelDomains].toSorted()).toEqual([
      "md",
      "mov",
      "pl",
      "py",
      "rs",
      "sh",
      "zip",
    ]);
    for (const fileLike of fileLikeTopLevelDomains) {
      // On IANA's list, and still never linked.
      expect(topLevelDomains).toContain(fileLike);
      expect(isLinkedTopLevelDomain(fileLike)).toBe(false);
    }
    expect(isLinkedTopLevelDomain("so")).toBe(true);
    expect(isLinkedTopLevelDomain("COM")).toBe(true);
    for (const notOnTheList of ["example", "js", "gz", "json", "smith", ""]) {
      expect(isLinkedTopLevelDomain(notOnTheList)).toBe(false);
    }
  });
});
