import { describe, expect, it } from "vitest";
import {
  parseSidebarPreferences,
  defaultSidebarPreferences,
} from "../src/renderer/lib/sidebarPreferences.ts";
import {
  capConversations,
  defaultSidebarFilter,
  type RowUnread,
  readRow,
  type SidebarFilter,
  type SidebarSectionKey,
  sidebarSections,
  sortConversations,
} from "../src/renderer/lib/sidebarSections.ts";
import type { ConversationEntry } from "../src/renderer/lib/conversations.ts";
import type { ChannelEntry } from "../src/renderer/lib/useChannels.ts";

const ada = { userId: "u-ada", name: "Ada" };

const channel = (id: string, extra: Partial<ChannelEntry> = {}): ChannelEntry => ({
  id,
  name: id,
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
  ...extra,
});

/** A one-to-one between Ada and `name`, its newest entry `minute` minutes past noon. */
const dm = (
  name: string,
  minute: number | null,
  extra: Partial<Omit<ChannelEntry, "conversation">> = {},
): ConversationEntry => ({
  ...channel(`d-${name}`),
  name: "",
  visibility: "private",
  memberCount: 2,
  conversation: {
    people: [
      { ...ada, isYou: true, isInWorkspace: true },
      { userId: `u-${name}`, name, isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt:
      minute === null ? null : `2026-12-01T12:${String(minute).padStart(2, "0")}:00.000Z`,
  },
  ...extra,
});

const notes: ConversationEntry = {
  ...channel("d-notes"),
  name: "",
  visibility: "private",
  memberCount: 1,
  conversation: {
    people: [{ ...ada, isYou: true, isInWorkspace: true }],
    isNotes: true,
    lastEntryAt: null,
  },
};

const unreadMap =
  (unread: Record<string, Partial<RowUnread>>) =>
  (id: string): RowUnread => ({ ...readRow, ...unread[id] });

const sectionsOf = (
  channels: ReadonlyArray<ChannelEntry>,
  options: {
    unread?: Record<string, Partial<RowUnread>>;
    filter?: Partial<SidebarFilter>;
    selectedId?: string | null;
    cap?: number;
  } = {},
) =>
  sidebarSections({
    channels,
    viewerId: ada.userId,
    selectedId: options.selectedId ?? null,
    filter: { ...defaultSidebarFilter, ...options.filter },
    unreadOf: unreadMap(options.unread ?? {}),
    ...(options.cap === undefined ? {} : { directMessageCap: options.cap }),
  });

const idsBy = (sections: ReturnType<typeof sectionsOf>) => {
  const idsOf = (key: SidebarSectionKey) =>
    sections.find((section) => section.key === key)?.items.map((item) => item.id) ?? [];
  return {
    shared: idsOf("shared"),
    favorites: idsOf("favorites"),
    channels: idsOf("channels"),
    directMessages: idsOf("directMessages"),
  };
};

/** Twelve read one-to-ones, the newest last (12:01 to 12:12). */
const twelve = Array.from({ length: 12 }, (_, index) => dm(`p${index + 1}`, index + 1));

describe("sidebarSections", () => {
  it("draws the four sections in their order, and never one for agents", () => {
    expect(sectionsOf([]).map((section) => section.key)).toEqual([
      "shared",
      "favorites",
      "channels",
      "directMessages",
    ]);
  });

  it("shows the eight most recent direct messages and the notes, with no row for the rest", () => {
    const { directMessages } = idsBy(sectionsOf([notes, ...twelve]));
    expect(directMessages).toEqual([
      "d-notes",
      "d-p12",
      "d-p11",
      "d-p10",
      "d-p9",
      "d-p8",
      "d-p7",
      "d-p6",
      "d-p5",
    ]);
  });

  it("keeps every unread direct message, past the cap if need be, and counts the selected DM toward the cap", () => {
    const unread = Object.fromEntries(
      ["d-p1", "d-p2", "d-p3"].map((id) => [id, { unreadCount: 1 }]),
    );
    const { directMessages } = idsBy(sectionsOf(twelve, { unread, cap: 4, selectedId: "d-p4" }));
    // Three unread plus the selected read DM fill the cap of 4 without popping a 5th row in.
    expect(directMessages).toEqual(["d-p4", "d-p3", "d-p2", "d-p1"]);
    const many = Object.fromEntries(twelve.map((each) => [each.id, { unreadCount: 2 }]));
    expect(idsBy(sectionsOf(twelve, { unread: many })).directMessages).toHaveLength(12);
  });

  it("never pops a 9th DM row in or out when switching between a channel and a top-8 DM", () => {
    const withNotes = [notes, ...twelve];
    const onChannel = idsBy(sectionsOf(withNotes, { selectedId: "general" })).directMessages;
    const onTopDm = idsBy(sectionsOf(withNotes, { selectedId: "d-p12" })).directMessages;
    const onEighthDm = idsBy(sectionsOf(withNotes, { selectedId: "d-p5" })).directMessages;
    const onNotes = idsBy(sectionsOf(withNotes, { selectedId: "d-notes" })).directMessages;
    expect(onChannel).toHaveLength(9); // notes + 8 DMs
    expect(onTopDm).toEqual(onChannel);
    expect(onEighthDm).toEqual(onChannel);
    expect(onNotes).toEqual(onChannel);
  });

  it("caps by the ids it keeps, counting a selected non-notes DM toward the cap", () => {
    const kept = capConversations(twelve, unreadMap({}), "d-p1", 2);
    expect([...kept].toSorted()).toEqual(["d-p1", "d-p12"]);

    // A selected unread DM also counts once toward the cap rather than adding an extra slot.
    const keptUnread = capConversations(
      twelve,
      unreadMap({ "d-p1": { unreadCount: 2 } }),
      "d-p1",
      2,
    );
    expect([...keptUnread].toSorted()).toEqual(["d-p1", "d-p12"]);
  });

  it("leaves archived channels out, unless one is on screen", () => {
    const old = channel("old", { archivedAt: "2026-11-30T12:00:00.000Z", isFavorite: true });
    const older = channel("older", { archivedAt: "2026-11-29T12:00:00.000Z" });
    expect(idsBy(sectionsOf([channel("general"), old, older]))).toEqual({
      shared: [],
      favorites: [],
      channels: ["general"],
      directMessages: [],
    });
    expect(idsBy(sectionsOf([channel("general"), old, older], { selectedId: "older" }))).toEqual({
      shared: [],
      favorites: [],
      channels: ["general", "older"],
      directMessages: [],
    });
  });

  it("with Unreads only, keeps only what is unread and the one on screen", () => {
    const general = channel("general");
    const art = channel("art");
    const sections = sectionsOf([general, art, dm("grace", 1), dm("alan", 2)], {
      unread: { art: { unreadCount: 3 }, "d-grace": { unreadCount: 1 } },
      filter: { unreadsOnly: true },
      selectedId: "general",
    });
    expect(idsBy(sections)).toEqual({
      shared: [],
      favorites: [],
      channels: ["general", "art"],
      directMessages: ["d-grace"],
    });
  });

  it("counts a muted row as unread only for a mention", () => {
    const sections = sectionsOf([channel("quiet"), channel("loud")], {
      unread: {
        quiet: { unreadCount: 9, muted: true },
        loud: { unreadCount: 2, mentionCount: 1, muted: true },
      },
      filter: { unreadsOnly: true },
    });
    expect(idsBy(sections).channels).toEqual(["loud"]);
  });

  it("sorts direct messages by recent activity or by name, the notes first either way", () => {
    const people = [dm("carol", 3), dm("alan", 1), dm("bea", null), dm("dan", 2)];
    expect(
      sortConversations([...people, notes], "recent", ada.userId).map((each) => each.id),
    ).toEqual(["d-notes", "d-bea", "d-carol", "d-dan", "d-alan"]);
    expect(
      idsBy(sectionsOf([notes, ...people], { filter: { sort: "alphabetical" } })).directMessages,
    ).toEqual(["d-notes", "d-alan", "d-bea", "d-carol", "d-dan"]);
  });

  it("leaves out muted rows when Show muted is off, but never the one on screen", () => {
    const channels = [channel("general"), channel("noisy"), dm("grace", 1), dm("alan", 2)];
    const unread = { noisy: { muted: true }, "d-grace": { muted: true } };
    expect(idsBy(sectionsOf(channels, { unread })).channels).toEqual(["general", "noisy"]);
    const hidden = idsBy(
      sectionsOf(channels, { unread, filter: { showMuted: false }, selectedId: "d-grace" }),
    );
    expect(hidden.channels).toEqual(["general"]);
    expect(hidden.directMessages).toEqual(["d-alan", "d-grace"]);
  });

  it("rolls up each section's badge as the Dock counts: muted rows only for mentions", () => {
    const sections = sectionsOf(
      [channel("general"), channel("muted"), dm("grace", 1), dm("alan", 2)],
      {
        unread: {
          general: { unreadCount: 5, mentionCount: 1 },
          muted: { unreadCount: 4, mentionCount: 2, muted: true },
          "d-grace": { unreadCount: 3 },
          "d-alan": { unreadCount: 6, muted: true },
        },
      },
    );
    const byKey = Object.fromEntries(sections.map((section) => [section.key, section]));
    // Channels count mentions; a muted conversation only its mentions.
    expect(byKey.channels?.rolledUpCount).toBe(3);
    expect(byKey.channels?.hasUnread).toBe(true);
    expect(byKey.directMessages?.rolledUpCount).toBe(3);
    expect(byKey.shared?.rolledUpCount).toBe(0);
    expect(byKey.shared?.hasUnread).toBe(false);
  });

  it("shows a starred channel or conversation only under Favorites", () => {
    const sections = sectionsOf(
      [
        channel("general"),
        channel("design", { isFavorite: true }),
        channel("partners", { isFavorite: true, slack: { channelName: "partners", shared: true } }),
        dm("grace", 1, { isFavorite: true }),
        dm("alan", 2),
      ],
      { unread: { design: { mentionCount: 2 } } },
    );
    expect(idsBy(sections)).toEqual({
      shared: [],
      favorites: ["design", "partners", "d-grace"],
      channels: ["general"],
      directMessages: ["d-alan"],
    });
    expect(sections.find((section) => section.key === "favorites")?.rolledUpCount).toBe(2);
    expect(sections.find((section) => section.key === "channels")?.rolledUpCount).toBe(0);
  });

  it("puts Slack Connect channels under Shared channels and the rest under Channels", () => {
    const sections = sectionsOf([
      channel("general"),
      channel("acme", { slack: { channelName: "acme-ext", shared: true } }),
      channel("synced", { slack: { channelName: "synced", shared: false } }),
      channel("old", { slack: { channelName: "old" } }),
    ]);
    expect(idsBy(sections)).toEqual({
      shared: ["acme"],
      favorites: [],
      channels: ["general", "synced", "old"],
      directMessages: [],
    });
  });
});

describe("parseSidebarPreferences", () => {
  it("reads what was saved, and the default for anything else", () => {
    expect(parseSidebarPreferences(null)).toEqual(defaultSidebarPreferences);
    expect(parseSidebarPreferences("not json")).toEqual(defaultSidebarPreferences);
    expect(parseSidebarPreferences("[1]")).toEqual(defaultSidebarPreferences);
    expect(
      parseSidebarPreferences(
        JSON.stringify({
          filter: { unreadsOnly: true, sort: "alphabetical", showMuted: false },
          collapsed: ["channels", "agents", "channels", 3],
        }),
      ),
    ).toEqual({
      filter: { unreadsOnly: true, sort: "alphabetical", showMuted: false },
      collapsed: ["channels"],
    });
    expect(
      parseSidebarPreferences(JSON.stringify({ filter: { sort: "oldest", unreadsOnly: "yes" } })),
    ).toEqual(defaultSidebarPreferences);
  });
});
