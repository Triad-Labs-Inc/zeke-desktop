import { describe, expect, it } from "vitest";
import type { LivePresence } from "../src/lib/liveNotices.ts";
import {
  defaultViewOptions,
  dmRows,
  homeSections,
  type ReadState,
  relativeTimeLabel,
  rowAccessibilityLabel,
  rowNameOf,
  type SectionKey,
  type SidebarInput,
  tabBadges,
} from "../src/lib/sidebarModel.ts";
import { readChannel, readConversation } from "../src/lib/wire.ts";
import { ada, bram } from "./fakes.ts";
import {
  bramDm,
  designChannel,
  generalChannel,
  grace,
  groupConversation,
  notesConversation,
  partnersChannel,
  slackDm,
} from "./shellSamples.ts";

const channel = (body: unknown) => {
  const read = readChannel(body);
  if (read === undefined) {
    throw new Error("A sample channel does not read.");
  }
  return read;
};

const conversation = (body: unknown) => {
  const read = readConversation(body);
  if (read === undefined) {
    throw new Error("A sample conversation does not read.");
  }
  return read;
};

const state = (change: Partial<ReadState> = {}): ReadState => ({
  latestSequence: 0,
  lastReadSequence: null,
  unreadCount: 0,
  mentionCount: 0,
  activityAt: null,
  ...change,
});

const input = (
  readState: ReadonlyArray<readonly [string, ReadState]> = [],
  presence: ReadonlyArray<readonly [string, LivePresence]> = [],
): SidebarInput => ({
  viewerId: ada.id,
  channels: [generalChannel, designChannel, partnersChannel].map(channel),
  conversations: [notesConversation, bramDm, groupConversation].map(conversation),
  readState: new Map(readState),
  presence: new Map(presence),
});

const at = (iso: string) => Date.parse(iso);

/** #general muted ("Nothing"), with five unread messages and `mentionCount` mentions. */
const mutedGeneral = (mentionCount: number): SidebarInput => ({
  ...input([[generalChannel.id, state({ unreadCount: 5, mentionCount })]]),
  notify: new Map([[generalChannel.id, "nothing"]]),
});

/** A group of four, hidden from Home: Bram, Grace and Devon in Zeke, Lin from Slack. */
const hiddenGroup = {
  _tag: "Conversation",
  id: "3d8e9f0a-1b2c-4d3e-9f4a-7b8c9d0e1f2a",
  people: [
    { userId: ada.id, name: ada.name, image: null, isInWorkspace: true },
    { userId: bram.id, name: bram.name, image: null, isInWorkspace: true },
    { userId: grace.id, name: grace.name, image: null, isInWorkspace: true },
    { userId: "devonUser04", name: "Devon", image: null, isInWorkspace: true },
  ],
  slackPeople: [{ id: "U456", name: "Lin", external: false, company: null }],
  lastEntryAt: "2026-12-09T08:00:00.000Z",
  isNotes: false,
  lastEntryPreview: { kind: "message", text: "Ship it", authorName: "Devon", isSelf: false },
} as const;

const withHidden = (
  readState: ReadonlyArray<readonly [string, ReadState]>,
  hidden: ReadonlyArray<unknown> = [hiddenGroup, slackDm],
): SidebarInput => ({
  ...input(readState),
  hiddenConversations: hidden.map(conversation),
});

const titles = (sections: ReturnType<typeof homeSections>) =>
  Object.fromEntries(
    sections.map((section) => [section.key, section.rows.map((row) => row.title)]),
  );

/** The name drawn on the notes of someone called `name`. */
const notesOf = (name: string) =>
  rowNameOf({ kind: "notes", title: `${name} (you)`, avatarPeople: [{ id: ada.id, name }] });

describe("sidebar model", () => {
  it("groups Favorites, Channels and Direct messages, a starred row only under Favorites", () => {
    const sections = homeSections(input(), defaultViewOptions);
    expect(sections.map(({ key }) => key)).toEqual(["favorites", "channels", "dms"]);
    expect(titles(sections)).toEqual({
      favorites: ["design"],
      channels: ["general", "partners"],
      // Direct messages are newest first, the person's notes kept first.
      dms: ["Ada (you)", "Bram, Grace", "Bram"],
    });
  });

  it("never lists a hidden conversation on Home, but lists it in DMs", () => {
    const home = homeSections(input(), defaultViewOptions);
    expect(home.flatMap(({ rows }) => rows).some(({ id }) => id === slackDm.id)).toBe(false);
    const dms = dmRows(input(), [...input().conversations, conversation(slackDm)]);
    expect(dms.map(({ title }) => title)).toEqual(["Bram, Grace", "Bram", "Lin", "Ada (you)"]);
  });

  it("rolls a collapsed section up to a dot and the sum of its mentions", () => {
    const counts = input([
      [generalChannel.id, state({ unreadCount: 4 })],
      [partnersChannel.id, state({ unreadCount: 2, mentionCount: 2 })],
      [bramDm.id, state({ unreadCount: 1, mentionCount: 1 })],
    ]);
    const collapsed = new Set<SectionKey>(["unread"]);
    const sections = homeSections(counts, { ...defaultViewOptions, collapsed });
    expect(sections.find(({ key }) => key === "unread")).toMatchObject({
      collapsed: true,
      rows: [],
      count: 3,
      rollup: { unread: true, mentionCount: 3 },
    });
    expect(sections.find(({ key }) => key === "dms")?.rows.length).toBe(2);
    expect(sections.find(({ key }) => key === "favorites")?.rollup).toEqual({
      unread: false,
      mentionCount: 0,
    });

    // Under Unreads only there is no Unread section: Channels rolls up its own.
    const onlyUnread = homeSections(counts, {
      ...defaultViewOptions,
      filter: "unreads",
      collapsed: new Set<SectionKey>(["channels"]),
    });
    expect(onlyUnread.find(({ key }) => key === "channels")).toMatchObject({
      collapsed: true,
      rows: [],
      rollup: { unread: true, mentionCount: 2 },
    });
  });

  it("shows only rows with a dot or a mention under Unreads only, dropping empty sections", () => {
    const counts = input([[bramDm.id, state({ mentionCount: 1 })]]);
    expect(titles(homeSections(counts, { ...defaultViewOptions, filter: "unreads" }))).toEqual({
      dms: ["Bram"],
    });
    expect(homeSections(input(), { ...defaultViewOptions, filter: "unreads" })).toEqual([]);
  });

  it("sorts channels by name or by recent activity, and direct messages always newest first", () => {
    const recent = input([
      [partnersChannel.id, state({ activityAt: Date.parse("2026-12-09T11:00:00Z") })],
      [bramDm.id, state({ activityAt: Date.parse("2026-12-09T12:00:00Z") })],
    ]);
    expect(titles(homeSections(recent, { ...defaultViewOptions, sort: "recent" }))).toEqual({
      favorites: ["design"],
      channels: ["partners", "general"],
      dms: ["Ada (you)", "Bram", "Bram, Grace"],
    });
    expect(titles(homeSections(recent, defaultViewOptions))).toEqual({
      favorites: ["design"],
      channels: ["general", "partners"],
      dms: ["Ada (you)", "Bram", "Bram, Grace"],
    });
  });

  it("marks Slack, EXT, private channels, self notes, stacked groups and presence", () => {
    const rows = homeSections(input([], [[bram.id, "away"]]), defaultViewOptions).flatMap(
      ({ rows: sectionRows }) => sectionRows,
    );
    const byTitle = new Map(rows.map((row) => [row.title, row]));
    expect(byTitle.get("partners")).toMatchObject({ slack: true, external: true, kind: "channel" });
    expect(byTitle.get("general")).toMatchObject({
      slack: false,
      external: false,
      isPrivate: false,
    });
    expect(byTitle.get("design")).toMatchObject({ isPrivate: true, isFavorite: true });
    expect(byTitle.get("Ada (you)")).toMatchObject({
      kind: "notes",
      avatarPeople: [{ id: ada.id, name: "Ada" }],
    });
    expect(byTitle.get("Bram")).toMatchObject({
      kind: "dm",
      presence: "away",
      preview: "See you at ten",
    });
    expect(byTitle.get("Bram, Grace")).toMatchObject({
      kind: "group",
      avatarPeople: [
        { id: bram.id, name: "Bram" },
        { id: grace.id, name: "Grace" },
      ],
      groupMemberCount: 2,
      presence: null,
      preview: "Grace: Shared a file",
    });
    const [lin] = dmRows(input(), [conversation(slackDm)]);
    expect(lin).not.toHaveProperty("groupMemberCount");
    expect(byTitle.get("Bram")).not.toHaveProperty("groupMemberCount");
    expect(lin).toMatchObject({
      title: "Lin",
      slack: true,
      external: true,
      company: "Globex",
      avatarPeople: [{ id: "U123", name: "Lin" }],
      presence: null,
      preview: "You: Thanks!",
    });
  });

  it("names one's own notes by first name and You, everyone else in full", () => {
    expect(notesOf("Maya Lindqvist")).toEqual({ name: "Maya", isYou: true });
    expect(notesOf("  Maya  ")).toEqual({ name: "Maya", isYou: true });
    // No name at all: "You" alone, never an empty row.
    expect(notesOf(" ")).toEqual({ name: "You", isYou: false });
    expect(rowNameOf({ kind: "notes", title: " (you)", avatarPeople: [] })).toEqual({
      name: "You",
      isYou: false,
    });
    // Another Maya, a group with one in it, and a channel keep their whole names.
    for (const [kind, title] of [
      ["dm", "Maya Lindqvist"],
      ["group", "Maya Lindqvist, Bram"],
      ["channel", "maya"],
    ] as const) {
      expect(rowNameOf({ kind, title, avatarPeople: [] })).toEqual({ name: title, isYou: false });
    }
    // The title itself, which search, sharing and the chat's header show, stays whole.
    const [notes] = dmRows(input(), [conversation(notesConversation)]);
    expect(notes?.title).toBe("Ada (you)");
  });

  it("says what a row no longer draws: Slack, away, offline, and that the notes are one's own", () => {
    const spoken = (body: unknown, presence: ReadonlyArray<readonly [string, LivePresence]> = []) =>
      dmRows({ ...input([], presence), othersOffline: true }, [conversation(body)]).map(
        rowAccessibilityLabel,
      );
    expect(spoken(bramDm, [[bram.id, "online"]])).toEqual(["Bram, online"]);
    expect(spoken(bramDm, [[bram.id, "away"]])).toEqual(["Bram, away"]);
    expect(spoken(bramDm, [[bram.id, "offline"]])).toEqual(["Bram, offline"]);
    // The room names only who is connected: whoever it leaves out is offline too.
    expect(spoken(bramDm)).toEqual(["Bram, offline"]);
    expect(spoken(slackDm)).toEqual(["Lin, Synced with Slack, external"]);
    expect(spoken(notesConversation, [[ada.id, "online"]])).toEqual(["Ada (you), online"]);
    // A group has nobody's presence.
    expect(spoken(groupConversation, [[bram.id, "online"]])).toEqual(["Bram, Grace"]);
    const channels = homeSections(input(), defaultViewOptions).flatMap(({ rows }) => rows);
    expect(channels.map(rowAccessibilityLabel)).toContain(
      "partners channel, Synced with Slack, external",
    );
  });

  it("says offline of nobody where it cannot be known, heard of or not", () => {
    // No connection, or a guest's, who hears only of some people.
    for (const [presence, spoken] of [
      [[], "Bram"],
      [[[bram.id, "offline"]], "Bram"],
      [[[bram.id, "away"]], "Bram, away"],
    ] as const) {
      const rows = dmRows(input([], presence), [conversation(bramDm)]);
      expect(rows.map(rowAccessibilityLabel)).toEqual([spoken]);
    }
  });

  it("says a channel is private, and nothing of a conversation, which always is", () => {
    const rows = homeSections(
      input([[designChannel.id, state({ unreadCount: 1 })]]),
      defaultViewOptions,
    ).flatMap(({ rows: sectionRows }) => sectionRows);
    const labels = rows.map(rowAccessibilityLabel);
    expect(labels).toContain("design channel, private, unread");
    expect(labels).toContain("general channel");
    expect(labels.filter((label) => label.includes("private"))).toHaveLength(1);
  });

  it("counts every other person of a bigger group, Slack people included, for its avatar", () => {
    const [group] = dmRows(input(), [conversation(hiddenGroup)]);
    expect(group).toMatchObject({
      kind: "group",
      avatarPeople: [
        { id: bram.id, name: "Bram" },
        { id: grace.id, name: "Grace" },
      ],
      groupMemberCount: 4,
      preview: "Devon: Ship it",
    });
  });

  it("bubbles unread channels and conversations, hidden ones included, into Unread first, newest first", () => {
    const sections = homeSections(
      withHidden([
        [generalChannel.id, state({ unreadCount: 3, activityAt: at("2026-12-09T09:30:00Z") })],
        [bramDm.id, state({ unreadCount: 1, activityAt: at("2026-12-09T11:00:00Z") })],
        [hiddenGroup.id, state({ unreadCount: 2, activityAt: at("2026-12-09T12:00:00Z") })],
      ]),
      defaultViewOptions,
    );
    expect(sections.map(({ key }) => key)).toEqual(["unread", "favorites", "channels", "dms"]);
    expect(sections[0]).toMatchObject({
      key: "unread",
      title: "Unread",
      collapsed: false,
      count: 3,
    });
    expect(titles(sections)).toEqual({
      unread: ["Bram, Grace, Devon, Lin", "Bram", "general"],
      favorites: ["design"],
      channels: ["partners"],
      dms: ["Ada (you)", "Bram, Grace"],
    });
    // A hidden conversation with nothing new stays off Home.
    const ids = sections.flatMap(({ rows }) => rows.map(({ id }) => id));
    expect(ids).not.toContain(slackDm.id);
    // Nothing shows twice.
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("puts a row back in its own section once it is read", () => {
    const unread = homeSections(
      input([[generalChannel.id, state({ unreadCount: 1 })]]),
      defaultViewOptions,
    );
    expect(titles(unread)).toMatchObject({ unread: ["general"], channels: ["partners"] });
    const read = homeSections(input([[generalChannel.id, state()]]), defaultViewOptions);
    expect(read.some(({ key }) => key === "unread")).toBe(false);
    expect(titles(read)).toMatchObject({ channels: ["general", "partners"] });
  });

  it("moves an unread favorite into Unread, leaving Favorites out while it is empty", () => {
    const sections = homeSections(
      input([[designChannel.id, state({ mentionCount: 1 })]]),
      defaultViewOptions,
    );
    expect(titles(sections)).toEqual({
      unread: ["design"],
      channels: ["general", "partners"],
      dms: ["Ada (you)", "Bram, Grace", "Bram"],
    });
  });

  it("leaves Direct messages out while every one of them waits in Unread", () => {
    const sections = homeSections(
      input([
        [notesConversation.id, state({ unreadCount: 1 })],
        [bramDm.id, state({ unreadCount: 1 })],
        [groupConversation.id, state({ unreadCount: 1 })],
      ]),
      defaultViewOptions,
    );
    expect(sections.map(({ key }) => key)).toEqual(["unread", "favorites", "channels"]);
    // The notes have no activity time, so they come last in Unread.
    expect(titles(sections)["unread"]).toEqual(["Bram, Grace", "Bram", "Ada (you)"]);
  });

  it("lists a conversation once even when it is both listed and hidden, or hidden twice", () => {
    const unread = [[bramDm.id, state({ unreadCount: 1 })]] as const;
    const sections = homeSections(
      withHidden(unread, [bramDm, bramDm, slackDm]),
      defaultViewOptions,
    );
    const ids = sections.flatMap(({ rows }) => rows.map(({ id }) => id));
    expect(ids.filter((id) => id === bramDm.id)).toEqual([bramDm.id]);
    expect(titles(sections)["unread"]).toEqual(["Bram"]);
  });

  it("bubbles a muted row only for its mentions", () => {
    expect(homeSections(mutedGeneral(0), defaultViewOptions).map(({ key }) => key)).toEqual([
      "favorites",
      "channels",
      "dms",
    ]);
    expect(titles(homeSections(mutedGeneral(2), defaultViewOptions))["unread"]).toEqual([
      "general",
    ]);
  });

  it("keeps unread rows in their own sections under Unreads only, a hidden one under Direct messages", () => {
    const sections = homeSections(
      withHidden([
        [generalChannel.id, state({ unreadCount: 1 })],
        [hiddenGroup.id, state({ mentionCount: 1, activityAt: at("2026-12-09T12:00:00Z") })],
        [bramDm.id, state({ unreadCount: 1 })],
      ]),
      { ...defaultViewOptions, filter: "unreads" },
    );
    expect(titles(sections)).toEqual({
      channels: ["general"],
      dms: ["Bram, Grace, Devon, Lin", "Bram"],
    });
  });

  it("shows a clay dot for unread and a number only for mentions", () => {
    const rows = homeSections(
      input([
        [generalChannel.id, state({ unreadCount: 12 })],
        [partnersChannel.id, state({ unreadCount: 1, mentionCount: 3 })],
      ]),
      defaultViewOptions,
    ).flatMap(({ rows: sectionRows }) => sectionRows);
    expect(rows.find(({ title }) => title === "general")).toMatchObject({
      unread: true,
      mentionCount: 0,
    });
    expect(rows.find(({ title }) => title === "partners")).toMatchObject({
      unread: true,
      mentionCount: 3,
    });
  });

  it("badges Home with channels and DMs with every conversation, hidden ones included", () => {
    const counts = input([
      [generalChannel.id, state({ unreadCount: 1 })],
      [bramDm.id, state({ unreadCount: 1, mentionCount: 1 })],
      [slackDm.id, state({ unreadCount: 2, mentionCount: 2 })],
    ]);
    // Overlapping listed + hidden conversations are counted once in both tabBadges and dmRows.
    expect(
      tabBadges(counts, [conversation(bramDm), conversation(slackDm), conversation(slackDm)]),
    ).toEqual({
      home: { unread: true, mentionCount: 0 },
      dms: { unread: true, mentionCount: 3 },
      inbox: { unread: false, mentionCount: 0 },
    });
    const rows = dmRows(counts, [
      conversation(bramDm),
      conversation(bramDm),
      conversation(slackDm),
    ]);
    expect(rows.map(({ id }) => id)).toEqual([bramDm.id, slackDm.id]);
  });

  it("writes short relative times", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(relativeTimeLabel(now - 20_000, now)).toBe("now");
    expect(relativeTimeLabel(now - 5 * 60_000, now)).toBe("5m");
    expect(relativeTimeLabel(now - 3 * 3_600_000, now)).toBe("3h");
    expect(relativeTimeLabel(now - 2 * 86_400_000, now)).toBe("2d");
    expect(relativeTimeLabel(Date.parse("2026-03-04T08:00:00Z"), now)).toBe("Mar 4");
  });

  it("omits archived channels by default and keeps them for guests who cannot browse", () => {
    const archivedChannel = {
      ...designChannel,
      archivedAt: "2026-12-08T10:00:00.000Z",
    };
    const base = {
      ...input(),
      channels: [generalChannel, archivedChannel],
    };
    const standard = homeSections(base, defaultViewOptions);
    const standardIds = standard.flatMap(({ rows }) => rows.map(({ id }) => id));
    expect(standardIds).not.toContain(archivedChannel.id);

    const guest = homeSections(base, defaultViewOptions, true);
    const guestIds = guest.flatMap(({ rows }) => rows.map(({ id }) => id));
    expect(guestIds).toContain(archivedChannel.id);

    const archivedUnread = {
      ...input([[archivedChannel.id, state({ unreadCount: 1 })]]),
      channels: [generalChannel, archivedChannel],
    };
    expect(tabBadges(archivedUnread, [], 0, false).home.unread).toBe(false);
    expect(tabBadges(archivedUnread, [], 0, true).home.unread).toBe(true);
  });
});
