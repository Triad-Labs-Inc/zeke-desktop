import {
  channelDescriptionMaxLength,
  channelNameMaxLength,
  channelNameRule,
  isChannelName,
  normalizeChannelDescription,
} from "@zeke/shared/channelNames";
import {
  archiveActionOf,
  canAddToChannel,
  canEditChannelDescription,
  canLeaveChannel,
  canRemoveFromChannel,
  canRenameChannel,
} from "@zeke/shared/workspacePermissions";
import type { NewChannel } from "./apiClient.ts";
import type { Channel, ChannelMember, Member, WorkspaceRole } from "./wire.ts";

/**
 * Browse channels, Create channel and a channel's details as pure
 * functions of what the app holds, in the desktop app's words
 * (`channelDirectory.ts`, `create-channel-dialog.tsx`,
 * `channelPageRules.ts`). Every button a screen shows asks
 * `@zeke/shared/workspacePermissions`, the rules the server enforces; the
 * server's answer stays the rule.
 */

// ---------------------------------------------------------------------------
// Names and descriptions.

/** Under the name field, always. */
export const channelNameHint = "Lowercase letters, numbers, hyphens and underscores.";

/**
 * What people type, in a channel name's shape as they type it: lower case,
 * a space becomes a hyphen. Anything else stays, so a character a name
 * cannot hold shows the rule rather than vanishing.
 */
export const toChannelName = (text: string) =>
  text.toLowerCase().replace(/\s/g, "-").slice(0, channelNameMaxLength);

/**
 * The rule under the name field, or `undefined` while the name fits. An
 * empty name shows it only once a save was tried.
 */
export const channelNameProblem = (name: string, tried: boolean): string | undefined => {
  if (name === "") {
    return tried ? channelNameRule : undefined;
  }
  return isChannelName(name) ? undefined : channelNameRule;
};

/** What is wrong with a description as typed, or `undefined` when it can be saved. */
export const channelDescriptionProblem = (text: string): string | undefined => {
  if (text.includes("\u0000")) {
    return "A description can't hold that character.";
  }
  return text.trim().length > channelDescriptionMaxLength
    ? `A description can be up to ${channelDescriptionMaxLength} characters.`
    : undefined;
};

/** "12/250": the description's length as it will be saved. */
export const descriptionCount = (text: string) =>
  `${text.trim().length}/${channelDescriptionMaxLength}`;

/** What each visibility says under the choice. */
export const visibilityLines: Readonly<Record<Channel["visibility"], string>> = {
  public: "Anyone in the workspace can find and join it.",
  private: "Only people added to it can see it.",
};

export type NewChannelCheck =
  | { readonly ok: true; readonly value: NewChannel }
  | { readonly ok: false; readonly problem: string };

/** The request Create channel sends, or why it cannot be sent yet. */
export const newChannelOf = (form: {
  readonly name: string;
  readonly visibility: Channel["visibility"];
  readonly description: string;
}): NewChannelCheck => {
  const nameProblem = channelNameProblem(form.name, true);
  if (nameProblem !== undefined) {
    return { ok: false, problem: nameProblem };
  }
  const descriptionProblem = channelDescriptionProblem(form.description);
  if (descriptionProblem !== undefined) {
    return { ok: false, problem: descriptionProblem };
  }
  const description = normalizeChannelDescription(form.description);
  return {
    ok: true,
    value: {
      name: form.name,
      visibility: form.visibility,
      ...(description === null ? {} : { description }),
    },
  };
};

// ---------------------------------------------------------------------------
// Browse channels.

/** Browse's tabs, in the order they show. */
export const browseTabs = ["all", "joined", "not-joined", "archived"] as const;

export type BrowseTab = (typeof browseTabs)[number];

export const browseTabTitles: Readonly<Record<BrowseTab, string>> = {
  all: "All",
  joined: "Joined",
  "not-joined": "Not joined",
  archived: "Archived",
};

/** What a tab says when it shows nothing, with no search typed. */
export const emptyBrowseLines: Readonly<Record<BrowseTab, string>> = {
  all: "There are no channels yet.",
  joined: "You have not joined any channels yet.",
  "not-joined": "You are in every public channel.",
  archived: "No channels are archived.",
};

/** Whether the channel is archived: read-only, nobody joins it, Home leaves it out. */
export const isArchivedChannel = (channel: Pick<Channel, "archivedAt">) =>
  channel.archivedAt !== undefined && channel.archivedAt !== null;

/** Whether the person is in it; a row cached before `isInChannel` was kept reads as in it. */
export const isInChannel = (channel: Pick<Channel, "isInChannel">) => channel.isInChannel !== false;

/** "general" first, then by name, as Home lists channels. */
export const byChannelOrder = (left: Channel, right: Channel) =>
  Number(right.isGeneral) - Number(left.isGeneral) || left.name.localeCompare(right.name);

/**
 * The workspace's public channels and the person's own, each once. Their
 * own entry wins: it is what Open and Leave act on, and a private channel
 * is only ever in it. A public channel the browse list says they are in,
 * missing from their loaded list, is one they left since it loaded.
 */
export const browseChannelsOf = (
  publicChannels: ReadonlyArray<Channel>,
  own: ReadonlyArray<Channel>,
  ownLoaded: boolean,
): Array<Channel> => {
  const ownById = new Map(own.map((channel) => [channel.id, channel]));
  const merged = new Map<string, Channel>();
  for (const channel of publicChannels) {
    const mine = ownById.get(channel.id);
    merged.set(
      channel.id,
      mine ??
        (ownLoaded && isInChannel(channel)
          ? { ...channel, isInChannel: false, memberCount: Math.max(0, channel.memberCount - 1) }
          : channel),
    );
  }
  for (const channel of own) {
    if (!merged.has(channel.id)) {
      merged.set(channel.id, channel);
    }
  }
  return [...merged.values()].sort(byChannelOrder);
};

/** Whether `channel` belongs under `tab`. Every tab but Archived holds active channels only. */
export const inBrowseTab = (channel: Channel, tab: BrowseTab): boolean => {
  const archived = isArchivedChannel(channel);
  if (tab === "archived") {
    return archived;
  }
  if (archived) {
    return false;
  }
  return tab === "all" || (tab === "joined") === isInChannel(channel);
};

/** The search box, ready to match: trimmed, lower case, without a leading `#`. */
export const browseNeedle = (query: string) => query.trim().replace(/^#/, "").trim().toLowerCase();

/** Whether the channel's name or description holds `needle` (from {@link browseNeedle}). */
export const matchesBrowseSearch = (channel: Channel, needle: string) =>
  needle === "" ||
  channel.name.toLowerCase().includes(needle) ||
  (channel.description ?? "").toLowerCase().includes(needle);

/** How many channels each tab holds, with the search applied. */
export const browseTabCounts = (
  channels: ReadonlyArray<Channel>,
  needle: string,
): Readonly<Record<BrowseTab, number>> => {
  const counts: Record<BrowseTab, number> = { all: 0, joined: 0, "not-joined": 0, archived: 0 };
  for (const channel of channels) {
    if (!matchesBrowseSearch(channel, needle)) {
      continue;
    }
    for (const tab of browseTabs) {
      if (inBrowseTab(channel, tab)) {
        counts[tab] += 1;
      }
    }
  }
  return counts;
};

/** The channels a tab shows for the search, in Home's order. */
export const browseRowsOf = (channels: ReadonlyArray<Channel>, tab: BrowseTab, needle: string) =>
  channels.filter((channel) => inBrowseTab(channel, tab) && matchesBrowseSearch(channel, needle));

/** "1 person", "3 people". */
export const peopleCount = (count: number) => (count === 1 ? "1 person" : `${count} people`);

/** A row's second line: who can find it, how many are in it, and whether the person is. */
export const browseRowDetail = (channel: Channel) =>
  [
    channel.visibility === "private" ? "Private" : "Public",
    peopleCount(channel.memberCount),
    ...(isArchivedChannel(channel) ? ["Archived"] : isInChannel(channel) ? ["Joined"] : []),
  ].join(" · ");

// ---------------------------------------------------------------------------
// A channel's details.

export type ArchiveChoice =
  /** Archive it: read-only for everyone, people stay in it. */
  | "archive"
  | "unarchive"
  /** The person could archive it, but it is synced with Slack, which must stop first. */
  | "stop-sync-first";

/** What the person may do in a channel's details. */
export interface ChannelAbilities {
  readonly rename: boolean;
  readonly editDescription: boolean;
  readonly archive: ArchiveChoice | null;
  readonly leave: boolean;
  /** Adding a member or admin (not a guest). */
  readonly addPeople: boolean;
  readonly addGuests: boolean;
}

const actorIn = (channel: Channel, role: WorkspaceRole) => ({
  role,
  isInChannel: isInChannel(channel),
  isCreator: channel.isCreator === true,
});

/**
 * What `role` may do to `channel`, asked of the shared permission rules.
 * A channel with any Slack link counts as synced, as the server reads it.
 */
export const channelAbilitiesOf = (channel: Channel, role: WorkspaceRole): ChannelAbilities => {
  const actor = actorIn(channel, role);
  const isArchived = isArchivedChannel(channel);
  const kind = "channel" as const;
  const rule = {
    kind,
    actor,
    visibility: channel.visibility,
    isGeneral: channel.isGeneral,
    isArchived,
  };
  const isSyncedWithSlack = channel.slack !== undefined && channel.slack !== null;
  const archive: ArchiveChoice | null =
    archiveActionOf({ ...rule, isSyncedWithSlack }) ??
    (isSyncedWithSlack && archiveActionOf({ ...rule, isSyncedWithSlack: false }) !== null
      ? "stop-sync-first"
      : null);
  const adds = (targetRole: WorkspaceRole) =>
    canAddToChannel({ kind, actor, targetRole, isArchived });
  return {
    rename: canRenameChannel({ kind, actor, isGeneral: channel.isGeneral, isArchived }),
    editDescription: canEditChannelDescription({ kind, actor, isArchived }),
    archive,
    leave: actor.isInChannel && canLeaveChannel({ kind, isGeneral: channel.isGeneral }),
    addPeople: adds("member"),
    addGuests: adds("guest"),
  };
};

/** Whether the person (`viewerId`, `role`) may remove `target` from `channel`. */
export const canRemoveMemberFrom = (
  channel: Channel,
  role: WorkspaceRole,
  viewerId: string,
  target: Pick<ChannelMember, "userId" | "role">,
) =>
  canRemoveFromChannel({
    kind: "channel",
    actor: { ...actorIn(channel, role), userId: viewerId },
    target,
    isGeneral: channel.isGeneral,
  });

/** "Created by Grace on 2 Jan 2026", or less when the server did not say. */
export const createdLine = (channel: Channel, formatDay: (iso: string) => string) => {
  const by =
    channel.createdByName === undefined
      ? ""
      : channel.createdByName === null
        ? " by someone no longer here"
        : ` by ${channel.createdByName}`;
  const on = channel.createdAt === undefined ? "" : ` on ${formatDay(channel.createdAt)}`;
  return by === "" && on === "" ? null : `Created${by}${on}`;
};

/** A day as the details say it: "2 Jan 2026", in the phone's time zone. */
export const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** Whether `name` or `email` holds the search, ignoring case. */
const personMatches = (
  person: { readonly name: string; readonly email?: string },
  needle: string,
) =>
  needle === "" ||
  person.name.toLowerCase().includes(needle) ||
  (person.email ?? "").toLowerCase().includes(needle);

/** A channel's people narrowed by the search, by name. */
export const filterChannelMembers = (members: ReadonlyArray<ChannelMember>, query: string) => {
  const needle = query.trim().toLowerCase();
  return members
    .filter((member) => personMatches(member, needle))
    .sort((left, right) => left.name.localeCompare(right.name));
};

/**
 * The workspace's people the person may add to `channel`: not in it, whose
 * access has not ended, and whose role they may add (only an owner or admin
 * adds a guest), narrowed by the search, by name.
 */
export const addableMembersOf = (input: {
  readonly channel: Channel;
  readonly role: WorkspaceRole;
  readonly workspaceMembers: ReadonlyArray<Member>;
  readonly channelMembers: ReadonlyArray<ChannelMember>;
  readonly query: string;
  readonly now: number;
}): Array<Member> => {
  const inChannel = new Set(input.channelMembers.map(({ userId }) => userId));
  const actor = actorIn(input.channel, input.role);
  const isArchived = isArchivedChannel(input.channel);
  const needle = input.query.trim().toLowerCase();
  return input.workspaceMembers
    .filter(
      (member) =>
        !inChannel.has(member.userId) &&
        (member.accessEndsAt === null || Date.parse(member.accessEndsAt) > input.now) &&
        canAddToChannel({ kind: "channel", actor, targetRole: member.role, isArchived }) &&
        personMatches(member, needle),
    )
    .sort((left, right) => left.name.localeCompare(right.name));
};

/** The question before archiving or unarchiving, and what it means. */
export const archiveConfirmation = (choice: "archive" | "unarchive", name: string) =>
  choice === "archive"
    ? {
        title: `Archive #${name}?`,
        message:
          "Nobody can post, react or edit in it. Its people keep reading it, and it moves to Archived in Browse channels.",
        action: "Archive",
      }
    : {
        title: `Unarchive #${name}?`,
        message: "Its people can post in it again, and anyone can find it as before.",
        action: "Unarchive",
      };

/** The question before leaving. */
export const leaveConfirmation = (channel: Channel) => ({
  title: `Leave #${channel.name}?`,
  message:
    channel.visibility === "private"
      ? "It's private: you can come back only if someone in it adds you."
      : "You can join it again from Browse channels.",
  action: "Leave",
});
