import { describe, expect, it } from "vitest";
import {
  directoryNeedle,
  directoryPeople,
  matchesDirectorySearch,
  roleFilterCounts,
  roleFilterPlurals,
  roleFilters,
  roleFilterTitles,
} from "../src/renderer/lib/membersDirectory.ts";

const ada = { name: "Ada Lovelace", email: "ada@test.invalid", role: "owner" } as const;
const charles = { name: "Charles Babbage", email: "charles@test.invalid", role: "admin" } as const;
const mary = { name: "Mary Somerville", email: "mary@test.invalid", role: "member" } as const;
const grace = { name: "Grace Hopper", email: "grace@test.invalid", role: "member" } as const;
const alan = { name: "Alan Turing", email: "alan@bletchley.co.uk", role: "guest" } as const;
const joan = { name: "Joan Clarke", email: "joan@gmail.com", role: "guest" } as const;
const people = [ada, charles, mary, grace, alan, joan];

describe("The role filter", () => {
  it("offers All, then each role, in plain words", () => {
    expect(roleFilters.map((filter) => roleFilterTitles[filter])).toEqual([
      "All",
      "Owner",
      "Admin",
      "Member",
      "Guest",
    ]);
  });

  it("names each pill's people in the plural, for an empty list", () => {
    expect(roleFilters.map((filter) => roleFilterPlurals[filter])).toEqual([
      "people",
      "owners",
      "admins",
      "members",
      "guests",
    ]);
  });

  it("counts everyone, and each role", () => {
    expect(roleFilterCounts(people)).toEqual({ all: 6, owner: 1, admin: 1, member: 2, guest: 2 });
    expect(roleFilterCounts([])).toEqual({ all: 0, owner: 0, admin: 0, member: 0, guest: 0 });
  });

  it("keeps only the role pressed, in the order given", () => {
    expect(directoryPeople(people, "member", "")).toEqual([mary, grace]);
    expect(directoryPeople(people, "all", "")).toEqual(people);
  });
});

describe("The directory's search", () => {
  it("ignores case and the spaces around it", () => {
    expect(directoryNeedle("  HoPPer ")).toBe("hopper");
    expect(matchesDirectorySearch(grace, directoryNeedle("  HoPPer "))).toBe(true);
    expect(matchesDirectorySearch(grace, "")).toBe(true);
  });

  it("finds by name, email, role, and a guest's company", () => {
    expect(directoryPeople(people, "all", "babb")).toEqual([charles]);
    expect(directoryPeople(people, "all", "mary@")).toEqual([mary]);
    expect(directoryPeople(people, "all", "admin")).toEqual([charles]);
    expect(directoryPeople(people, "all", "guest")).toEqual([alan, joan]);
    expect(directoryPeople(people, "all", "bletchley")).toEqual([alan]);
  });

  it("never reads a company from a personal mail provider, and only for guests", () => {
    expect(directoryPeople(people, "all", "gmail")).toEqual([joan]);
    // Found by the email itself, not as a company: the same for a member.
    expect(directoryPeople([{ ...alan, role: "member" }], "all", "bletchley")).toHaveLength(1);
  });

  it("combines with the role pressed", () => {
    expect(directoryPeople(people, "guest", "alan")).toEqual([alan]);
    expect(directoryPeople(people, "owner", "alan")).toEqual([]);
  });
});
