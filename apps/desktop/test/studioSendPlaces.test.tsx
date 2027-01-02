// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { offeredSendChoices, studioSendChoices } from "../src/renderer/lib/studioSendPlaces.ts";
import type { ChannelEntry } from "../src/renderer/lib/useChannels.ts";

const channel = (id: string, fields: Partial<ChannelEntry> = {}): ChannelEntry => ({
  id,
  name: id,
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 28,
  conversation: null,
  ...fields,
});
const dm = (id: string, names: ReadonlyArray<string>, isInWorkspace = true): ChannelEntry =>
  channel(id, {
    name: "",
    visibility: "private",
    conversation: {
      people: ["ada", ...names].map((name) => ({
        userId: name,
        name,
        isYou: name === "ada",
        isInWorkspace: name === "ada" || isInWorkspace,
      })),
      isNotes: names.length === 0,
      lastEntryAt: null,
    },
  });

const choices = studioSendChoices({
  viewerId: "ada",
  channels: [
    channel("design"),
    channel("northwind", { memberCount: 1, slack: { channelName: "nw", shared: true } }),
    channel("synced", { slack: { channelName: "team" } }),
    channel("not-mine", { isInChannel: false }),
    dm("d-devon", ["devon"]),
    dm("d-group", ["devon", "maya"]),
    dm("d-left", ["sam"], false),
    dm("d-notes", []),
  ],
  people: [
    { userId: "ada", name: "ada" },
    { userId: "devon", name: "devon" },
    { userId: "priya", name: "priya" },
  ],
});

describe("where a passage can be sent", () => {
  it("lists what the person can post in, and each person once", () => {
    expect(choices.map(({ key }) => key)).toEqual([
      "design",
      "northwind",
      "synced",
      "d-devon",
      "d-group",
      "d-notes",
      "person:priya",
    ]);
  });

  it("says who will see it", () => {
    expect(Object.fromEntries(choices.map(({ key, audience }) => [key, audience]))).toEqual({
      design: "28 members will see this.",
      northwind: "1 member and people at another company will see this.",
      synced: "28 members, and # team in Slack will see this.",
      "d-devon": "Direct message. Only devon will see this.",
      "d-group": "devon, maya will see this.",
      "d-notes": "Only you will see this.",
      "person:priya": "Direct message. Only priya will see this.",
    });
  });

  it("offers the recent ones first, then what matches", () => {
    const keysFor = (query: string, recent: ReadonlyArray<string> = []) =>
      offeredSendChoices(choices, query, recent).choices.map(({ key }) => key);
    expect(offeredSendChoices(choices, "", ["d-devon", "gone", "design"])).toMatchObject({
      label: "Recent",
      choices: [{ key: "d-devon" }, { key: "design" }],
    });
    expect(keysFor("dev")).toEqual(["d-devon", "d-group"]);
    expect(keysFor("dev", ["d-group"])).toEqual(["d-group", "d-devon"]);
    expect(keysFor("#de")).toEqual(["design"]);
    expect(keysFor("@pri")).toEqual(["person:priya"]);
    expect(keysFor("custmer")).toEqual([]);
  });
});
