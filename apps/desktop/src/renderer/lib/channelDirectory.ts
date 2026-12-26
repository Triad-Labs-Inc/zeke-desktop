import { isConversation } from "./conversations.ts";
import type { ChannelEntry, WorkspaceChannels } from "./useChannels.ts";

/**
 * Browse channels' directory as pure functions of what the window has
 * loaded: the workspace's public channels (`browse`) and the person's own
 * list, merged into one list of ordinary channels, then the tab and the
 * search on top. Nothing here asks the network: typing narrows at once.
 *
 * The directory never holds a conversation, and a private channel only
 * when the person is in it: the server lists no other (`listPublicChannels`
 * and `listChannelsOf`), and the merge adds nothing of its own.
 */

/** The directory's tabs, in the order they show. */
export const directoryTabs = ["all", "joined", "not-joined", "archived"] as const;

export type DirectoryTab = (typeof directoryTabs)[number];

/** What each tab is called. */
export const directoryTabTitles: Readonly<Record<DirectoryTab, string>> = {
  all: "All",
  joined: "Joined",
  "not-joined": "Not joined",
  archived: "Archived",
};

/** Whether the channel is archived: nobody joins it, and the sidebar leaves it out. */
export function isArchivedChannel(channel: Pick<ChannelEntry, "archivedAt">): boolean {
  return channel.archivedAt !== undefined && channel.archivedAt !== null;
}

/** "general" first, then by name, as the sidebar lists channels. */
const inDirectoryOrder = (left: ChannelEntry, right: ChannelEntry) =>
  Number(right.isGeneral) - Number(left.isGeneral) || left.name.localeCompare(right.name);

/**
 * The workspace's public channels and the person's own channels, each id
 * once. The person's own entry wins, since their list is what Open and
 * Leave act on; a public channel missing from a loaded list of theirs is
 * one they are not in (they left it since Browse loaded). Conversations
 * are never kept.
 */
export function directoryChannels(
  browse: ReadonlyArray<ChannelEntry>,
  shown: Pick<WorkspaceChannels, "channels" | "status"> | undefined,
): ReadonlyArray<ChannelEntry> {
  const own = (shown?.channels ?? []).filter((channel) => !isConversation(channel));
  const ownById = new Map(own.map((channel) => [channel.id, channel]));
  const listKnown = shown?.status === "loaded";
  const merged = new Map<string, ChannelEntry>();
  for (const channel of browse) {
    if (isConversation(channel)) {
      continue;
    }
    const mine = ownById.get(channel.id);
    merged.set(
      channel.id,
      mine ??
        (listKnown && channel.isInChannel
          ? { ...channel, isInChannel: false, memberCount: Math.max(0, channel.memberCount - 1) }
          : channel),
    );
  }
  for (const channel of own) {
    if (!merged.has(channel.id)) {
      merged.set(channel.id, channel);
    }
  }
  return [...merged.values()].toSorted(inDirectoryOrder);
}

/** Whether `channel` belongs under `tab`. Every tab but Archived holds active channels only. */
export function inDirectoryTab(channel: ChannelEntry, tab: DirectoryTab): boolean {
  const archived = isArchivedChannel(channel);
  if (tab === "archived") {
    return archived;
  }
  if (archived) {
    return false;
  }
  return tab === "all" || (tab === "joined") === channel.isInChannel;
}

/** What the search box holds, ready to match: trimmed, lowercase, without a leading `#`. */
export function directoryNeedle(query: string): string {
  return query.trim().replace(/^#/u, "").trim().toLowerCase();
}

/** Whether the channel's name or description holds `needle` (from {@link directoryNeedle}). */
export function matchesDirectorySearch(channel: ChannelEntry, needle: string): boolean {
  if (needle === "") {
    return true;
  }
  return (
    channel.name.toLowerCase().includes(needle) ||
    (channel.description ?? "").toLowerCase().includes(needle)
  );
}

/** How many channels each tab holds, with the search applied. */
export function directoryTabCounts(
  channels: ReadonlyArray<ChannelEntry>,
  needle: string,
): Readonly<Record<DirectoryTab, number>> {
  const counts: Record<DirectoryTab, number> = {
    all: 0,
    joined: 0,
    "not-joined": 0,
    archived: 0,
  };
  for (const channel of channels) {
    if (!matchesDirectorySearch(channel, needle)) {
      continue;
    }
    for (const tab of directoryTabs) {
      if (inDirectoryTab(channel, tab)) {
        counts[tab] += 1;
      }
    }
  }
  return counts;
}

/** The channels a tab shows for the search, in directory order. */
export function directoryRows(
  channels: ReadonlyArray<ChannelEntry>,
  tab: DirectoryTab,
  needle: string,
): ReadonlyArray<ChannelEntry> {
  return channels.filter(
    (channel) => inDirectoryTab(channel, tab) && matchesDirectorySearch(channel, needle),
  );
}

/**
 * What the sidebar's Browse channels says to screen readers: the active
 * channels the person is in. Archived ones and conversations do not count.
 */
export function joinedChannelCount(channels: ReadonlyArray<ChannelEntry>): number {
  return channels.filter(
    (channel) => !isConversation(channel) && channel.isInChannel && !isArchivedChannel(channel),
  ).length;
}
