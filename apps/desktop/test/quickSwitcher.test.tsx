import { describe, expect, it } from "vitest";
import {
  matchRank,
  matchSegments,
  offersBrowseChannels,
  type SwitcherItem,
  type SwitcherPerson,
  type SwitcherSource,
  switcherNeedle,
  switcherSections,
  withOperator,
} from "../src/renderer/lib/quickSwitcher.ts";
import type { ChannelEntry } from "../src/renderer/lib/useChannels.ts";

const viewerId = "u-ada";

const channel = (id: string, name: string, extra: Partial<ChannelEntry> = {}): ChannelEntry => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
  ...extra,
});

const person = (userId: string, name: string) => ({
  userId,
  name,
  isYou: userId === viewerId,
  isInWorkspace: true,
});

const conversation = (
  id: string,
  people: ReadonlyArray<{ userId: string; name: string }>,
  isNotes = false,
): ChannelEntry => ({
  ...channel(id, "", { visibility: "private" }),
  memberCount: people.length + 1,
  conversation: {
    people: [person(viewerId, "Ada Lovelace"), ...people.map((p) => person(p.userId, p.name))],
    isNotes,
    lastEntryAt: null,
  },
});

const candidate = (userId: string, name: string): SwitcherPerson => ({
  userId,
  name,
});

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const designOps = channel("c-design-ops", "design-ops");
const webDesign = channel("c-web-design", "web-design");
const redesigns = channel("c-redesigns", "redesigns", { visibility: "private" });
const notes = conversation("d-notes", [], true);
const withGrace = conversation("d-grace", [{ userId: "u-grace", name: "Grace Hopper" }]);
const group = conversation("d-group", [
  { userId: "u-grace", name: "Grace Hopper" },
  { userId: "u-alan", name: "Alan Turing" },
]);

const source = (extra: Partial<SwitcherSource> = {}): SwitcherSource => ({
  viewerId,
  channels: [general, design, designOps, webDesign, redesigns, notes, withGrace, group],
  people: [
    candidate(viewerId, "Ada Lovelace"),
    candidate("u-grace", "Grace Hopper"),
    candidate("u-alan", "Alan Turing"),
    candidate("u-desi", "Desi Arnaz"),
  ],
  recentChannelIds: [],
  recentSearches: [],
  currentChannelId: null,
  badgeOf: () => 0,
  docs: [],
  recentDocIds: [],
  currentDocId: null,
  ...extra,
});

const names = (items: ReadonlyArray<SwitcherItem>) =>
  items.map((item) => (item.kind === "recent-search" ? item.query : item.name));

const sectionsOf = (query: string, extra: Partial<SwitcherSource> = {}) =>
  switcherSections(source(extra), query).map((section) => ({
    id: section.id,
    names: names(section.items),
  }));

describe("matchRank", () => {
  it("ranks the whole name over its start, a word's start, then anywhere", () => {
    expect(matchRank("design", "design")).toBe(4);
    expect(matchRank("design-ops", "design")).toBe(3);
    expect(matchRank("web-design", "design")).toBe(2);
    expect(matchRank("redesigns", "design")).toBe(1);
    expect(matchRank("general", "design")).toBe(0);
    expect(matchRank("Grace Hopper", "hop")).toBe(2);
  });

  it("finds a word's start past an earlier match inside a word", () => {
    expect(matchRank("redesign design", "design")).toBe(2);
  });
});

describe("switcherNeedle", () => {
  it("reads # as channels only and @ as people only", () => {
    expect(switcherNeedle("#Gen")).toEqual({ scope: "channels", text: "gen" });
    expect(switcherNeedle(" @ada ")).toEqual({ scope: "people", text: "ada" });
    expect(switcherNeedle("design")).toEqual({ scope: "all", text: "design" });
  });

  it("matches nothing for an empty box or search operators", () => {
    expect(switcherNeedle("   ")).toBeNull();
    expect(switcherNeedle("has:file")).toBeNull();
    expect(switcherNeedle("deploy in:#general")).toBeNull();
  });
});

describe("switcherSections while typing", () => {
  it("ranks exact, then prefix, then word start, then anywhere", () => {
    expect(sectionsOf("design")).toEqual([
      { id: "channels", names: ["design", "design-ops", "web-design", "redesigns"] },
    ]);
  });

  it("breaks ties by recency, then unread, then name", () => {
    const tied = [channel("c-b", "beta-x"), channel("c-a", "beta-y"), channel("c-c", "beta-z")];
    expect(sectionsOf("beta", { channels: tied, recentChannelIds: ["c-c"] })[0]?.names).toEqual([
      "beta-z",
      "beta-x",
      "beta-y",
    ]);
    expect(
      sectionsOf("beta", {
        channels: tied,
        badgeOf: (item) => (item.id === "c-a" ? 2 : 0),
      })[0]?.names,
    ).toEqual(["beta-y", "beta-x", "beta-z"]);
  });

  it("keeps a leading # to channels and @ to direct messages and people", () => {
    expect(sectionsOf("#gen")).toEqual([{ id: "channels", names: ["general"] }]);
    expect(sectionsOf("@gra")).toEqual([
      { id: "dms", names: ["Grace Hopper", "Grace Hopper, Alan Turing"] },
    ]);
    expect(sectionsOf("@ala")).toEqual([
      { id: "dms", names: ["Grace Hopper, Alan Turing"] },
      { id: "people", names: ["Alan Turing"] },
    ]);
  });

  it("lists messageable people without a one-to-one, never the viewer or someone outside candidates", () => {
    expect(sectionsOf("des")).toEqual([
      { id: "channels", names: ["design", "design-ops", "web-design", "redesigns"] },
      { id: "people", names: ["Desi Arnaz"] },
    ]);
    // Grace has a one-to-one, which lists her; Ada is the viewer (her notes are a DM).
    expect(sectionsOf("grace").map((section) => section.id)).toEqual(["dms"]);
    expect(sectionsOf("ada")).toEqual([{ id: "dms", names: ["Ada Lovelace (you)"] }]);
  });

  it("offers nothing local for search operators, and never an agent", () => {
    expect(sectionsOf("has:file")).toEqual([]);
    const everything = switcherSections(source(), "a").flatMap((section) => section.items);
    expect(everything.length).toBeGreaterThan(0);
    expect(everything.every((item) => item.kind === "channel" || item.kind === "person")).toBe(
      true,
    );
    expect(names(everything).some((name) => /agent/i.test(name))).toBe(false);
  });
});

describe("switcherSections while empty", () => {
  it("lists recent channels newest first, without the one on screen, then recent searches", () => {
    expect(
      sectionsOf("", {
        recentChannelIds: ["c-design", "c-gone", "d-grace", "c-general"],
        currentChannelId: "c-design",
        recentSearches: ["deploy", "has:file"],
      }),
    ).toEqual([
      { id: "recent", names: ["Grace Hopper", "general"] },
      { id: "recent-searches", names: ["deploy", "has:file"] },
    ]);
  });

  it("falls back to the workspace's list while nothing is recent", () => {
    const sections = sectionsOf("", { currentChannelId: "c-general" });
    expect(sections.map((section) => section.id)).toEqual(["workspace"]);
    expect(sections[0]?.names[0]).toBe("design");
    // Eight in the workspace, less the one on screen.
    expect(sections[0]?.names).toHaveLength(7);
  });

  it("carries each row's unread count", () => {
    const [recent] = switcherSections(
      source({
        recentChannelIds: ["c-design"],
        badgeOf: (item) => (item.id === "c-design" ? 4 : 0),
      }),
      "",
    );
    expect(recent?.items[0]).toMatchObject({ kind: "channel", name: "design", badge: 4 });
  });
});

describe("matchSegments", () => {
  it("marks a word's start as search does, else the first place it appears", () => {
    expect(matchSegments("Grace Hopper", "hop")).toEqual([
      { text: "Grace ", matched: false },
      { text: "Hop", matched: true },
      { text: "per", matched: false },
    ]);
    expect(matchSegments("redesigns", "design")).toEqual([
      { text: "re", matched: false },
      { text: "design", matched: true },
      { text: "s", matched: false },
    ]);
    expect(matchSegments("general", "")).toEqual([{ text: "general", matched: false }]);
  });
});

describe("withOperator", () => {
  it("puts the operator at the end with one space before it", () => {
    expect(withOperator("", "in:#")).toBe("in:#");
    expect(withOperator("deploy  ", "from:@")).toBe("deploy from:@");
    expect(withOperator("deploy", "has:file")).toBe("deploy has:file ");
  });

  it("never doubles a has: or an operator still waiting for its value", () => {
    expect(withOperator("has:file deploy", "has:file")).toBe("has:file deploy");
    expect(withOperator("deploy HAS:LINK", "has:link")).toBe("deploy HAS:LINK");
    expect(withOperator("deploy in:#", "in:#")).toBe("deploy in:#");
    expect(withOperator("deploy from:", "from:@")).toBe("deploy from:");
  });

  it("replaces an in: or from: already there", () => {
    expect(withOperator("deploy in:#general", "in:#")).toBe("deploy in:#");
    expect(withOperator('from:@"Grace Hopper" deploy', "from:@")).toBe("deploy from:@");
  });
});

describe("offersBrowseChannels", () => {
  it("is offered with nothing typed, after a lone #, and for its own words", () => {
    expect(offersBrowseChannels("")).toBe(true);
    expect(offersBrowseChannels("   ")).toBe(true);
    expect(offersBrowseChannels("#")).toBe(true);
    expect(offersBrowseChannels("browse")).toBe(true);
    expect(offersBrowseChannels("Chan")).toBe(true);
  });

  it("is not offered for a person, other words, or search operators", () => {
    expect(offersBrowseChannels("@")).toBe(false);
    expect(offersBrowseChannels("@browse")).toBe(false);
    expect(offersBrowseChannels("deploy")).toBe(false);
    expect(offersBrowseChannels("browse in:#general")).toBe(false);
  });
});
