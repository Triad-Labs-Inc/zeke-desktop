import { clippedPreviewText } from "@zeke/shared/conversationPreviews";
import { conversationCompanyOf, conversationTitleOf } from "@zeke/shared/conversationTitles";
import { firstNameOf } from "@zeke/shared/docPlaces";
import { type ChannelNotify, isMutedSetting } from "@zeke/shared/notifySettings";
import { unreadCountWords } from "@zeke/shared/unreadCounts";
import { createRowKeeper } from "./keepUnchanged.ts";
import type { LivePresence } from "./liveNotices.ts";
import type { Channel, Conversation, ConversationLastEntryPreview } from "./wire.ts";

/**
 * What Home and the DMs tab show, as pure functions of the workspace's
 * channels, conversations, read state and presence: the sections, their
 * rows, the rolled-up marks of a collapsed section, and the tab badges.
 * No React Native here, so the rules run in Vitest.
 *
 * Unread is an ink dot, never a count; mentions are a number. A muted
 * channel or conversation (its own setting "Nothing") is subdued: no dot,
 * only its mentions. Titles and previews use the words the desktop app
 * uses (`@zeke/shared`).
 */

/** The person's read state in one channel, from `channel-sequences` and live notices. */
export interface ReadState {
  readonly latestSequence: number;
  readonly lastReadSequence: number | null;
  readonly unreadCount: number;
  readonly mentionCount: number;
  /** When a live notice last said it has a new message, in epoch milliseconds. */
  readonly activityAt: number | null;
}

export interface SidebarInput {
  readonly viewerId: string;
  readonly channels: ReadonlyArray<Channel>;
  /** The conversations listed on Home. */
  readonly conversations: ReadonlyArray<Conversation>;
  /**
   * The conversations the person hid from Home. One still rises into Home's
   * Unread while it has news, so a hidden group DM is never missed.
   */
  readonly hiddenConversations?: ReadonlyArray<Conversation>;
  readonly readState: ReadonlyMap<string, ReadState>;
  readonly presence: ReadonlyMap<string, LivePresence>;
  /** Whether anyone missing from `presence` is offline (`liveRoom.ts`), rather than not known. */
  readonly othersOffline?: boolean;
  /** The person's own notification settings; a channel left out is `usual`. */
  readonly notify?: ReadonlyMap<string, ChannelNotify>;
}

export type SectionKey = "unread" | "favorites" | "channels" | "dms";

export type ViewFilter = "all" | "unreads";

export type ViewSort = "alphabetical" | "recent";

export interface ViewOptions {
  readonly filter: ViewFilter;
  /** How Favorites and Channels are ordered; Direct messages and Unread are always newest first. */
  readonly sort: ViewSort;
  readonly collapsed: ReadonlySet<SectionKey>;
}

export const defaultViewOptions: ViewOptions = {
  filter: "all",
  sort: "alphabetical",
  collapsed: new Set(),
};

export type RowKind = "channel" | "dm" | "group" | "notes";

/** Someone drawn in a row's avatar: `id` picks their tint, `name` their initial. */
export interface AvatarPerson {
  readonly id: string;
  readonly name: string;
}

export interface SidebarRow {
  readonly id: string;
  readonly kind: RowKind;
  /** A channel's bare name, or a conversation's title ("Ada", "Ada, Bram", "Grace (you)"). */
  readonly title: string;
  readonly isPrivate: boolean;
  readonly isFavorite: boolean;
  /** Muted by the person: shown subdued, with its mentions alone. */
  readonly muted: boolean;
  /** The ink dot; never on a muted row. */
  readonly unread: boolean;
  readonly mentionCount: number;
  /** Synced with Slack: a mark in the chat's header; Home and DMs only say it to a screen reader. */
  readonly slack: boolean;
  /** Shared with another company through Slack Connect: the `EXT` badge. */
  readonly external: boolean;
  /** The other companies of a conversation's Slack Connect people, or `null`. */
  readonly company: string | null;
  /**
   * A conversation's other people, at most two, for its avatar or a group's
   * stack: each one's user id (or Slack person id), for their tint, and name.
   */
  readonly avatarPeople: ReadonlyArray<AvatarPerson>;
  /**
   * A group's other people, all of them (Zeke and Slack), so its avatar can
   * draw the first person and the rest as a count once there are three or more.
   */
  readonly groupMemberCount?: number;
  /**
   * A one-to-one's other person's presence, or the person's own on their
   * notes; `null` when unknown, or for a group or a channel.
   */
  readonly presence: LivePresence | null;
  /** A conversation's last entry as one line, or `null`. */
  readonly preview: string | null;
  /** The newest activity known, in epoch milliseconds, or `null`. */
  readonly activityAt: number | null;
}

export interface Rollup {
  readonly unread: boolean;
  readonly mentionCount: number;
}

export interface SidebarSection {
  readonly key: SectionKey;
  readonly title: string;
  readonly collapsed: boolean;
  /** Empty while collapsed: the header shows {@link rollup} instead. */
  readonly rows: ReadonlyArray<SidebarRow>;
  /** How many rows the section holds, collapsed or not ("3 active" on Unread). */
  readonly count: number;
  readonly rollup: Rollup;
}

const emptyReadState: ReadState = {
  latestSequence: 0,
  lastReadSequence: null,
  unreadCount: 0,
  mentionCount: 0,
  activityAt: null,
};

const sectionTitles: Readonly<Record<SectionKey, string>> = {
  unread: "Unread",
  favorites: "Favorites",
  channels: "Channels",
  dms: "Direct messages",
};

const latest = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.max(a, b);

const timeOf = (iso: string | null) => {
  if (iso === null) {
    return null;
  }
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : time;
};

/** What kind of row a conversation is, by its other people. */
export const conversationKind = (conversation: Conversation, viewerId: string): RowKind => {
  if (conversation.isNotes) {
    return "notes";
  }
  const others =
    conversation.people.filter(({ userId }) => userId !== viewerId).length +
    (conversation.slackPeople?.length ?? 0);
  return others > 1 ? "group" : "dm";
};

/** A conversation's last entry as one line: "You: …", "Ada: …" in a group, or the words alone. */
const previewLine = (
  preview: ConversationLastEntryPreview | null | undefined,
  kind: RowKind,
): string | null => {
  if (preview === null || preview === undefined) {
    return null;
  }
  const text = clippedPreviewText(preview.text);
  if (preview.isSelf) {
    return `You: ${text}`;
  }
  return kind === "group" && preview.authorName !== null ? `${preview.authorName}: ${text}` : text;
};

const countsOf = (state: ReadState, muted: boolean) => ({
  muted,
  unread: !muted && state.unreadCount > 0,
  mentionCount: state.mentionCount,
});

const isMutedIn = (input: Pick<SidebarInput, "notify">, channelId: string) =>
  isMutedSetting(input.notify?.get(channelId) ?? "usual");

export const channelRow = (channel: Channel, input: SidebarInput): SidebarRow => {
  const state = input.readState.get(channel.id) ?? emptyReadState;
  return {
    id: channel.id,
    kind: "channel",
    title: channel.name,
    isPrivate: channel.visibility === "private",
    isFavorite: channel.isFavorite === true,
    ...countsOf(state, isMutedIn(input, channel.id)),
    slack: channel.slack !== undefined && channel.slack !== null,
    external: channel.slack?.shared === true,
    company: null,
    avatarPeople: [],
    presence: null,
    preview: null,
    activityAt: state.activityAt,
  };
};

/**
 * What is sure of someone's presence, or `null`. "Offline" is said of
 * everyone who is or of nobody: whether a guest heard of someone going
 * offline would depend on when they connected.
 */
const presenceIn = (
  input: Pick<SidebarInput, "presence" | "othersOffline">,
  userId: string,
): LivePresence | null => {
  const known = input.presence.get(userId) ?? "offline";
  return known === "offline" && input.othersOffline !== true ? null : known;
};

export const conversationRow = (
  conversation: Conversation,
  input: Pick<SidebarInput, "viewerId" | "readState" | "presence" | "othersOffline" | "notify">,
): SidebarRow => {
  const state = input.readState.get(conversation.id) ?? emptyReadState;
  const kind = conversationKind(conversation, input.viewerId);
  const others = conversation.people.filter(({ userId }) => userId !== input.viewerId);
  const slackPeople = conversation.slackPeople ?? [];
  const people: ReadonlyArray<AvatarPerson> = [
    ...others.map(({ userId, name }) => ({ id: userId, name })),
    ...slackPeople.map(({ id, name }) => ({ id, name })),
  ];
  const [onlyOther] = others;
  const self = conversation.people.find(({ userId }) => userId === input.viewerId);
  const facing = kind === "notes" ? self : slackPeople.length === 0 ? onlyOther : undefined;
  return {
    id: conversation.id,
    kind,
    title: conversationTitleOf(conversation, input.viewerId),
    isPrivate: true,
    isFavorite: conversation.isFavorite === true,
    ...countsOf(state, isMutedIn(input, conversation.id)),
    slack: conversation.slack !== undefined && conversation.slack !== null,
    external: conversation.slack?.external === true || slackPeople.some(({ external }) => external),
    company: conversationCompanyOf(slackPeople),
    avatarPeople:
      kind === "notes" && self !== undefined
        ? [{ id: self.userId, name: self.name }]
        : people.slice(0, 2),
    ...(kind === "group" ? { groupMemberCount: people.length } : {}),
    presence: kind !== "group" && facing !== undefined ? presenceIn(input, facing.userId) : null,
    preview: previewLine(conversation.lastEntryPreview, kind),
    activityAt: latest(timeOf(conversation.lastEntryAt), state.activityAt),
  };
};

const titleCollator = new Intl.Collator(undefined, { sensitivity: "base" });

const byTitle = (a: SidebarRow, b: SidebarRow) =>
  titleCollator.compare(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const byRecent = (a: SidebarRow, b: SidebarRow) => {
  if (a.activityAt !== b.activityAt) {
    if (a.activityAt === null) {
      return 1;
    }
    if (b.activityAt === null) {
      return -1;
    }
    return b.activityAt - a.activityAt;
  }
  return byTitle(a, b);
};

/** `rows` in `sort`'s order; the person's notes stay first among conversations, as the server lists them. */
const sorted = (rows: ReadonlyArray<SidebarRow>, sort: ViewSort) => {
  const compare = sort === "recent" ? byRecent : byTitle;
  return [...rows].sort((a, b) => {
    if ((a.kind === "notes") !== (b.kind === "notes")) {
      return a.kind === "notes" ? -1 : 1;
    }
    return compare(a, b);
  });
};

/** The rolled-up marks of `rows`: a dot if any is unread, and the sum of their mentions. */
const rollupOf = (rows: ReadonlyArray<SidebarRow>): Rollup => ({
  unread: rows.some(({ unread }) => unread),
  mentionCount: rows.reduce((sum, { mentionCount }) => sum + mentionCount, 0),
});

const isUnread = (row: SidebarRow) => row.unread || row.mentionCount > 0;

/**
 * The channels Home lists: archived ones are read-only and wait under
 * Browse channels › Archived, as the desktop sidebar leaves them out.
 */
const activeChannels = (channels: ReadonlyArray<Channel>) =>
  channels.filter((channel) => channel.archivedAt === undefined || channel.archivedAt === null);

/** `rows` with any second row of the same id left out. */
const uniqueById = (rows: ReadonlyArray<SidebarRow>) => {
  const seen = new Set<string>();
  return rows.filter(({ id }) => {
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
};

/**
 * Home's sections.
 *
 * With "All": Unread first while anything has a dot or a mention (channels,
 * listed conversations and hidden ones, newest first), then Favorites
 * (starred channels and conversations), Channels and Direct messages. A row
 * in Unread is left out of the others until it is read, so nothing shows
 * twice; a hidden conversation shows only while it is unread.
 *
 * With "Unreads only" there is no Unread section: each section keeps only
 * its rows with a dot or a mention (a hidden conversation's under Direct
 * messages), and a section left empty goes.
 *
 * Favorites and Channels follow `options.sort`; Direct messages are always
 * newest first (notes kept first), as a person looks for the last
 * conversation, not a name. An empty Favorites never shows. Archived
 * channels are left out unless `includeArchived` is true (guests cannot
 * open Browse channels).
 */
export const homeSections = (
  input: SidebarInput,
  options: ViewOptions,
  includeArchived = false,
): ReadonlyArray<SidebarSection> => {
  const visibleChannels = includeArchived ? input.channels : activeChannels(input.channels);
  const channelRows = visibleChannels.map((channel) => channelRow(channel, input));
  const conversationRows = input.conversations.map((conversation) =>
    conversationRow(conversation, input),
  );
  const listedIds = new Set(conversationRows.map(({ id }) => id));
  const hiddenRows = (input.hiddenConversations ?? [])
    .filter(({ id }) => !listedIds.has(id))
    .map((conversation) => conversationRow(conversation, input));
  const unreadHiddenRows = uniqueById(hiddenRows).filter(isUnread);

  const bubbling = options.filter === "all";
  const unreadRows = bubbling
    ? [...channelRows, ...conversationRows, ...unreadHiddenRows].filter(isUnread).sort(byRecent)
    : [];
  const inUnread = new Set(unreadRows.map(({ id }) => id));

  const all = [...channelRows, ...conversationRows];
  const groups: ReadonlyArray<readonly [SectionKey, ReadonlyArray<SidebarRow>]> = [
    ["unread", unreadRows],
    ["favorites", all.filter(({ isFavorite }) => isFavorite)],
    ["channels", channelRows.filter(({ isFavorite }) => !isFavorite)],
    [
      "dms",
      [
        ...conversationRows.filter(({ isFavorite }) => !isFavorite),
        ...(bubbling ? [] : unreadHiddenRows),
      ],
    ],
  ];
  const ordered = (key: SectionKey, rows: ReadonlyArray<SidebarRow>) =>
    key === "unread" ? rows : sorted(rows, key === "dms" ? "recent" : options.sort);
  return groups.flatMap(([key, listed]) => {
    // A row waiting in Unread is left out of its own section until it is read.
    const rows = key === "unread" ? listed : listed.filter(({ id }) => !inUnread.has(id));
    const shown = options.filter === "unreads" ? rows.filter(isUnread) : rows;
    const emptiedByUnread = rows.length === 0 && listed.length > 0;
    if (
      shown.length === 0 &&
      (key === "unread" || key === "favorites" || options.filter === "unreads" || emptiedByUnread)
    ) {
      return [];
    }
    const collapsed = options.collapsed.has(key);
    return [
      {
        key,
        title: sectionTitles[key],
        collapsed,
        rows: collapsed ? [] : ordered(key, shown),
        count: shown.length,
        rollup: rollupOf(rows),
      },
    ];
  });
};

/**
 * The DMs tab: every conversation the person can reach, hidden ones
 * included, newest first.
 */
export const dmRows = (
  input: Pick<SidebarInput, "viewerId" | "readState" | "presence" | "othersOffline" | "notify">,
  conversations: ReadonlyArray<Conversation>,
): ReadonlyArray<SidebarRow> =>
  uniqueById(conversations.map((conversation) => conversationRow(conversation, input))).sort(
    byRecent,
  );

/**
 * {@link homeSections} for a Home on screen: a row that says what it said
 * last time is the same object, so its view is not drawn again. A notice
 * changes a row or two, and Home may hold a thousand.
 */
export const createHomeSections = () => {
  const startOver = createRowKeeper<SidebarRow>();
  return (...args: Parameters<typeof homeSections>): ReadonlyArray<SidebarSection> => {
    const keep = startOver();
    return homeSections(...args).map((section) => ({
      ...section,
      rows: section.rows.map((row) => keep(row)),
    }));
  };
};

/** {@link dmRows} for a DMs tab on screen, its rows kept as {@link createHomeSections} keeps Home's. */
export const createDmRows = () => {
  const startOver = createRowKeeper<SidebarRow>();
  return (...args: Parameters<typeof dmRows>): ReadonlyArray<SidebarRow> => {
    const keep = startOver();
    return dmRows(...args).map((row) => keep(row));
  };
};

export interface TabBadges {
  /** Channels: Home's own tab. */
  readonly home: Rollup;
  /** Every conversation, hidden ones included. */
  readonly dms: Rollup;
  /** The Inbox's unread items, counted (the count reads "unread", not "mentions"). */
  readonly inbox: Rollup;
}

const rollupIds = (
  ids: ReadonlyArray<{ readonly id: string }>,
  input: Pick<SidebarInput, "readState" | "notify">,
): Rollup => {
  let unread = false;
  let mentionCount = 0;
  for (const { id } of ids) {
    const state = input.readState.get(id);
    if (state === undefined) {
      continue;
    }
    mentionCount += state.mentionCount;
    if (!unread && state.unreadCount > 0 && !isMutedIn(input, id)) {
      unread = true;
    }
  }
  return { unread, mentionCount };
};

export const tabBadges = (
  input: SidebarInput,
  hiddenConversations: ReadonlyArray<Conversation>,
  inboxUnreadCount = 0,
  includeArchived = false,
): TabBadges => {
  const home = rollupIds(includeArchived ? input.channels : activeChannels(input.channels), input);
  const listedIds = new Set(input.conversations.map(({ id }) => id));
  const seenHidden = new Set<string>();
  const uniqueHidden = hiddenConversations.filter(({ id }) => {
    if (listedIds.has(id) || seenHidden.has(id)) {
      return false;
    }
    seenHidden.add(id);
    return true;
  });
  const listedDms = rollupIds(input.conversations, input);
  const hiddenDms = rollupIds(uniqueHidden, input);
  return {
    home,
    dms: {
      unread: listedDms.unread || hiddenDms.unread,
      mentionCount: listedDms.mentionCount + hiddenDms.mentionCount,
    },
    inbox: { unread: inboxUnreadCount > 0, mentionCount: inboxUnreadCount },
  };
};

const monthNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** A short time for a row: "now", "5m", "3h", "2d", then "Mar 4". */
export const relativeTimeLabel = (at: number, now: number): string => {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) {
    return "now";
  }
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d`;
  }
  const date = new Date(at);
  return `${monthNames[date.getMonth()] ?? ""} ${date.getDate()}`;
};

/**
 * A row's name as Home and DMs draw it. The person's own notes are their
 * first name with a quiet "You" after it, or "You" alone for an account
 * with no name; everyone else keeps their whole title, so someone who
 * shares that first name still reads apart.
 */
export const rowNameOf = (
  row: Pick<SidebarRow, "kind" | "title" | "avatarPeople">,
): { readonly name: string; readonly isYou: boolean } => {
  if (row.kind !== "notes") {
    return { name: row.title, isYou: false };
  }
  const first = firstNameOf(row.avatarPeople[0]?.name ?? "").trim();
  return first === "" ? { name: "You", isYou: false } : { name: first, isYou: true };
};

/**
 * Spoken label for a sidebar row. It says what the row leaves undrawn too:
 * the whole name, away and offline (only online has a dot), and Slack; and
 * that a channel is private, since its lock is only drawn.
 */
export const rowAccessibilityLabel = (row: SidebarRow): string => {
  const parts: Array<string> = [row.kind === "channel" ? `${row.title} channel` : row.title];
  if (row.kind === "channel" && row.isPrivate) {
    parts.push("private");
  }
  if (row.presence !== null) {
    parts.push(row.presence);
  }
  if (row.mentionCount > 0) {
    parts.push(unreadCountWords(row.mentionCount, "mention", "mentions"));
  } else if (row.unread) {
    parts.push("unread");
  }
  if (row.muted) {
    parts.push("muted");
  }
  if (row.slack) {
    parts.push("Synced with Slack");
  }
  if (row.external) {
    parts.push("external");
  }
  return parts.join(", ");
};

/** Spoken label for a tab or collapsed section with its rolled-up unread/mention state. */
export const rollupAccessibilityLabel = (label: string, rollup: Rollup): string => {
  if (rollup.mentionCount > 0) {
    return `${label}, ${unreadCountWords(rollup.mentionCount, "mention", "mentions")}`;
  }
  return rollup.unread ? `${label}, unread` : label;
};
