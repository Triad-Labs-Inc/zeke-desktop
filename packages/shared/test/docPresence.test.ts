import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  docPresenceColorOf,
  docPresenceColors,
  docPresenceInitial,
  docPresenceLabel,
  docPresenceName,
  sameDocPresencePeople,
} from "../src/docPresence.ts";

describe("docPresenceColorOf", () => {
  it("gives the same person the same colour every time", () => {
    expect(docPresenceColorOf("user-1")).toBe(docPresenceColorOf("user-1"));
  });

  it("spreads people over the whole palette", () => {
    const seen = new Set(
      Array.from({ length: 200 }, (_, index) => docPresenceColorOf(`user-${index}`)),
    );
    expect(seen.size).toBe(docPresenceColors.length);
  });

  it("starts with the Paper file's two pairs", () => {
    expect(docPresenceColors[0]).toEqual({ strong: "#3F8F6B", tint: "#D9E6DF" });
    expect(docPresenceColors[1]).toEqual({ strong: "#5B6FB5", tint: "#DCE2F0" });
  });

  it("is readable without Effect", () => {
    const source = readFileSync(new URL("../src/docPresence.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from "/);
  });
});

describe("docPresenceName", () => {
  it("falls back for a blank name", () => {
    expect(docPresenceName("  ")).toBe("Someone");
    expect(docPresenceName(" Priya ")).toBe("Priya");
  });
});

describe("docPresenceInitial", () => {
  it("is the name's first character, upper case, or ? for none", () => {
    expect(docPresenceInitial("priya")).toBe("P");
    expect(docPresenceInitial("élodie")).toBe("É");
    expect(docPresenceInitial("😀 Kes")).toBe("😀");
    expect(docPresenceInitial("")).toBe("?");
  });
});

describe("docPresenceLabel", () => {
  it("names up to three people, then counts the rest", () => {
    expect(docPresenceLabel([])).toBeNull();
    expect(docPresenceLabel(["Priya"])).toBe("Priya is here");
    expect(docPresenceLabel(["Priya", "Jonah"])).toBe("Priya and Jonah are here");
    expect(docPresenceLabel(["Priya", "Jonah", "Kes"])).toBe("Priya, Jonah and Kes are here");
    expect(docPresenceLabel(["Priya", "Jonah", "Kes", "Lin", "Ada"])).toBe(
      "Priya, Jonah and 3 others are here",
    );
  });
});

describe("sameDocPresencePeople", () => {
  const priya = { userId: "u-priya", name: "Priya" };
  const jonah = { userId: "u-jonah", name: "Jonah" };

  it("holds for the same people, in the same order, with the same names", () => {
    expect(sameDocPresencePeople([], [])).toBe(true);
    expect(sameDocPresencePeople([priya, jonah], [{ ...priya }, { ...jonah }])).toBe(true);
  });

  it("fails for another order, another name, or another count", () => {
    expect(sameDocPresencePeople([priya, jonah], [jonah, priya])).toBe(false);
    expect(sameDocPresencePeople([priya], [{ ...priya, name: "Priya S" }])).toBe(false);
    expect(sameDocPresencePeople([priya], [priya, jonah])).toBe(false);
  });
});
