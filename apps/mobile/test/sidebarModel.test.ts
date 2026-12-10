import { describe, expect, it } from "vitest";
import type { LivePresence } from "../src/lib/liveNotices.ts";
import {
  defaultViewOptions,
  dmRows,
  homeSections,
  type ReadState,
  relativeTimeLabel,
  rollupAccessibilityLabel,
  rowAccessibilityLabel,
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

const titles = (sections: ReturnType<typeof homeSections>) =>
  Object.fromEntries(
    sections.map((section) => [section.key, section.rows.map((row) => row.title)]),
  );

describe("sidebar model", () => {
  it("groups Favorites, Channels and Direct messages, a starred row only under Favorites", () => {
    expect(titles(homeSections(input(), defaultViewOptions))).toEqual({
      favorites: ["design"],
      channels: ["general", "partners"],
      dms: ["Ada (you)", "Bram", "Bram, Grace"],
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
    const collapsed = new Set<SectionKey>(["channels"]);
    const sections = homeSections(counts, { ...defaultViewOptions, collapsed });
    const channels = sections.find(({ key }) => key === "channels");
    expect(channels).toMatchObject({
      collapsed: true,
      rows: [],
      rollup: { unread: true, mentionCount: 2 },
    });
    expect(sections.find(({ key }) => key === "dms")?.rows.length).toBe(3);
    expect(sections.find(({ key }) => key === "favorites")?.rollup).toEqual({
      unread: false,
      mentionCount: 0,
    });
  });

  it("shows only rows with a dot or a mention under Unreads only, dropping empty sections", () => {
    const counts = input([[bramDm.id, state({ mentionCount: 1 })]]);
    expect(titles(homeSections(counts, { ...defaultViewOptions, filter: "unreads" }))).toEqual({
      dms: ["Bram"],
    });
    expect(homeSections(input(), { ...defaultViewOptions, filter: "unreads" })).toEqual([]);
  });

  it("sorts by name, or by recent activity with the person's notes kept first", () => {
    const recent = input([
      [partnersChannel.id, state({ activityAt: Date.parse("2026-12-09T11:00:00Z") })],
      [bramDm.id, state({ activityAt: Date.parse("2026-12-09T12:00:00Z") })],
    ]);
    expect(titles(homeSections(recent, { ...defaultViewOptions, sort: "recent" }))).toEqual({
      favorites: ["design"],
      channels: ["partners", "general"],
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
      presence: null,
      preview: "Grace: Shared a file",
    });
    const [lin] = dmRows(input(), [conversation(slackDm)]);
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
      [slackDm.id, state({ unreadCount: 2, mentionCount: 2 })],
    ]);
    expect(tabBadges(counts, [conversation(slackDm)])).toEqual({
      home: { unread: true, mentionCount: 0 },
      dms: { unread: true, mentionCount: 2 },
      inbox: { unread: false, mentionCount: 0 },
    });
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

  it("writes spoken accessibility labels for rows, tabs, and collapsed sections", () => {
    const sections = homeSections(
      input(
        [
          [partnersChannel.id, state({ unreadCount: 4, mentionCount: 2 })],
          [bramDm.id, state({ unreadCount: 1 })],
        ],
        [[bram.id, "online"]],
      ),
      defaultViewOptions,
    );
    const channels = sections.find(({ key }) => key === "channels")?.rows ?? [];
    const dms = sections.find(({ key }) => key === "dms")?.rows ?? [];
    const partners = channels.find(({ id }) => id === partnersChannel.id);
    const dm = dms.find(({ id }) => id === bramDm.id);
    expect(partners === undefined ? "" : rowAccessibilityLabel(partners)).toBe(
      "partners channel, 2 mentions, Synced with Slack, external",
    );
    expect(dm === undefined ? "" : rowAccessibilityLabel(dm)).toBe("Bram, online, unread");
    expect(rollupAccessibilityLabel("Home", { unread: true, mentionCount: 0 })).toBe(
      "Home, unread",
    );
    expect(rollupAccessibilityLabel("DMs", { unread: true, mentionCount: 3 })).toBe(
      "DMs, 3 mentions",
    );
    expect(rollupAccessibilityLabel("Inbox", { unread: false, mentionCount: 0 })).toBe("Inbox");
  });
});
