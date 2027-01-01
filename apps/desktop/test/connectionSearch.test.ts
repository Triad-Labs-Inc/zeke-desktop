import { describe, expect, it } from "vitest";
import { connectionDirectory } from "../src/connectionDirectory.ts";
import { isNamed, makeConnectionSearch } from "../src/renderer/lib/connectionSearch.ts";

const search = makeConnectionSearch(connectionDirectory);
const idsFor = (query: string) => search(query).map((app) => app.appId);

describe("Searching for an app by what somebody wants done", () => {
  // The first ones found, in order.
  it.each<[string, ReadonlyArray<string>]>([
    ["refund", ["stripe", "intercom"]],
    ["find an issue", ["linear", "atlassian", "sentry"]],
    ["look up a payment", ["stripe"]],
    ["Look up PAYMENTS", ["stripe"]],
    ["jira", ["atlassian"]],
    ["what was said in a meeting", ["granola"]],
    ["meeting notes", ["granola"]],
    ["search the web", ["exa"]],
    ["read an error", ["sentry"]],
    ["feature flag", ["posthog"]],
    ["edit a wiki page", ["notion", "atlassian"]],
    ["customer conversations", ["intercom"]],
    ["draw on a whiteboard", ["miro"]],
    ["deployment logs", ["vercel"]],
    ["company", ["attio"]],
    ["base", ["airtable", "notion"]],
    ["bases", ["airtable", "notion"]],
    ["releases", ["sentry"]],
    ["read a file", ["notion", "paper"]],
    ["open a file", ["paper"]],
  ])("%s", (query, first) => {
    expect(idsFor(query).slice(0, first.length)).toEqual(first);
  });

  it("finds just the two apps of the board for “refund”", () => {
    expect(idsFor("refund")).toEqual(["stripe", "intercom"]);
  });

  it.each([
    ["lin", "linear"],
    ["Notoin", "notion"],
    ["linaer", "linear"],
    ["paymnets", "stripe"],
    ["calender", "notion"],
    ["postgress", "supabase"],
    ["Pâper", "paper"],
    ["databases", "neon"],
  ])("forgives “%s”", (query, first) => {
    expect(idsFor(query)[0]).toBe(first);
  });

  it("takes a word as it was typed when an app has it", () => {
    // "tablet" is one letter from "table", which several apps have.
    const apps = [
      { ...connectionDirectory[0]!, name: "Slate", words: ["tablet"] },
      { ...connectionDirectory[0]!, name: "Grid", words: ["tabled"] },
    ];
    expect(makeConnectionSearch(apps)("tablet").map((app) => app.name)).toEqual(["Slate"]);
    expect(idsFor("notes")).toEqual(idsFor("note"));
  });

  it.each(["rota", "refund the rota", "x7", "?!", "   "])("finds nothing for “%s”", (query) => {
    expect(idsFor(query)).toEqual([]);
  });

  it("keeps the order of the list between apps that match as well", () => {
    const apps = connectionDirectory.filter((app) => ["granola", "fireflies"].includes(app.appId));
    const ids = (list: typeof apps) =>
      makeConnectionSearch(list)("minutes").map((app) => app.appId);
    expect(ids(apps)).toEqual(["granola", "fireflies"]);
    expect(ids(apps.toReversed())).toEqual(["fireflies", "granola"]);
  });

  it("knows an unlisted app by its name", () => {
    expect(isNamed("Team rota", "ROTA")).toBe(true);
    expect(isNamed("Team rota", "refund")).toBe(false);
    expect(isNamed("Team rota", "?!")).toBe(false);
  });
});
