import { describe, expect, it } from "vitest";
import {
  directoryChannels,
  directoryNeedle,
  directoryRows,
  directoryTabCounts,
  inDirectoryTab,
  isArchivedChannel,
  joinedChannelCount,
  matchesDirectorySearch,
} from "../src/renderer/lib/channelDirectory.ts";
import type { ChannelEntry } from "../src/renderer/lib/useChannels.ts";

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

const general = channel("c-general", "general");
const design = channel("c-design", "design", { description: "Mockups and Reviews" });
const lounge = channel("c-lounge", "lounge", { isInChannel: false });
const plans = channel("c-plans", "plans", { visibility: "private" });
const history = channel("c-history", "history", {
  isInChannel: false,
  archivedAt: "2026-11-30T12:00:00.000Z",
});
const withGrace: ChannelEntry = {
  ...channel("d-grace", "", { visibility: "private", memberCount: 2 }),
  conversation: { people: [], isNotes: false, lastEntryAt: null },
};

const ids = (channels: ReadonlyArray<ChannelEntry>) => channels.map((entry) => entry.id);
const loaded = (channels: ReadonlyArray<ChannelEntry>) => ({
  status: "loaded" as const,
  channels,
});

describe("directoryChannels", () => {
  it("merges the public channels with the person's own, general first, then by name", () => {
    const merged = directoryChannels([lounge, design, general, history], loaded([general, plans]));
    expect(ids(merged)).toEqual(["c-general", "c-design", "c-history", "c-lounge", "c-plans"]);
  });

  it("never keeps a conversation, from either list", () => {
    const merged = directoryChannels([design, withGrace], loaded([general, withGrace]));
    expect(ids(merged)).toEqual(["c-general", "c-design"]);
  });

  it("prefers the person's own entry, and marks a channel left since Browse loaded", () => {
    const renamed = { ...general, memberCount: 9 };
    const zeroCount = channel("c-zero", "zero", { memberCount: 0 });
    const merged = directoryChannels([general, design, zeroCount], loaded([renamed]));
    expect(merged.find((entry) => entry.id === "c-general")).toBe(renamed);
    const leftDesign = merged.find((entry) => entry.id === "c-design");
    expect(leftDesign?.isInChannel).toBe(false);
    expect(leftDesign?.memberCount).toBe(2);
    expect(merged.find((entry) => entry.id === "c-zero")?.memberCount).toBe(0);
  });

  it("trusts Browse's own word while the person's list is not loaded", () => {
    const merged = directoryChannels([design], { status: "loading", channels: [] });
    expect(merged[0]?.isInChannel).toBe(true);
    expect(ids(directoryChannels([design], undefined))).toEqual(["c-design"]);
  });
});

describe("the directory's tabs", () => {
  it("puts active channels under All and Joined or Not joined, archived ones apart", () => {
    expect(inDirectoryTab(design, "all")).toBe(true);
    expect(inDirectoryTab(design, "joined")).toBe(true);
    expect(inDirectoryTab(design, "not-joined")).toBe(false);
    expect(inDirectoryTab(lounge, "not-joined")).toBe(true);
    expect(inDirectoryTab(lounge, "joined")).toBe(false);
    for (const tab of ["all", "joined", "not-joined"] as const) {
      expect(inDirectoryTab(history, tab)).toBe(false);
    }
    expect(inDirectoryTab(history, "archived")).toBe(true);
    expect(inDirectoryTab(design, "archived")).toBe(false);
  });

  it("counts each tab with the search applied", () => {
    const all = [general, design, lounge, plans, history];
    expect(directoryTabCounts(all, "")).toEqual({
      all: 4,
      joined: 3,
      "not-joined": 1,
      archived: 1,
    });
    expect(directoryTabCounts(all, "o")).toEqual({
      all: 2,
      joined: 1,
      "not-joined": 1,
      archived: 1,
    });
  });

  it("lists a tab's rows that match, in the order given", () => {
    const all = [general, design, lounge, plans];
    expect(ids(directoryRows(all, "joined", ""))).toEqual(["c-general", "c-design", "c-plans"]);
    expect(ids(directoryRows(all, "all", "review"))).toEqual(["c-design"]);
    expect(directoryRows(all, "archived", "")).toEqual([]);
  });
});

describe("the directory's search", () => {
  it("trims, lowercases and drops a leading #", () => {
    expect(directoryNeedle("  #Design ")).toBe("design");
    expect(directoryNeedle("# ")).toBe("");
    expect(directoryNeedle("C#")).toBe("c#");
  });

  it("matches a name or a description, and everything for nothing typed", () => {
    expect(matchesDirectorySearch(design, "")).toBe(true);
    expect(matchesDirectorySearch(design, "sig")).toBe(true);
    expect(matchesDirectorySearch(design, "mockups")).toBe(true);
    expect(matchesDirectorySearch(lounge, "mockups")).toBe(false);
    expect(matchesDirectorySearch({ ...lounge, description: null }, "x")).toBe(false);
  });
});

describe("isArchivedChannel and joinedChannelCount", () => {
  it("tell archived channels apart, which the joined count leaves out", () => {
    expect(isArchivedChannel(history)).toBe(true);
    expect(isArchivedChannel(design)).toBe(false);
    expect(isArchivedChannel({ archivedAt: null })).toBe(false);
    const archivedJoined = { ...history, isInChannel: true };
    expect(joinedChannelCount([general, design, lounge, withGrace, archivedJoined])).toBe(2);
  });
});
