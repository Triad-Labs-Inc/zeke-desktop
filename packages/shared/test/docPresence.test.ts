import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { docPresenceColorOf, docPresenceColors, docPresenceName } from "../src/docPresence.ts";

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
