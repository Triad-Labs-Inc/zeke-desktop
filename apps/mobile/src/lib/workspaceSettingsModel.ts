import {
  effectiveRetention,
  type RetentionChoice,
  retentionChoices,
  retentionForever,
  retentionWords,
} from "@zeke/shared/messageRetention";
import {
  formatStorageSize,
  storagePoolBytesPerMember,
  storageUsedOfLimit,
} from "@zeke/shared/storagePool";
import {
  canChangeLinkPreviews,
  canChangeMessageRetention,
  canLeaveWorkspace,
  canManagePublicDocLinks,
  canRenameWorkspace,
  canSeeStorage,
} from "@zeke/shared/workspacePermissions";
import type { Channel, Workspace, WorkspaceRole, WorkspaceStorage } from "./wire.ts";

/**
 * Workspace settings and a channel's "Keep messages" as pure functions, in
 * the desktop app's words (`messages-settings.tsx`, `storage-settings.tsx`,
 * `workspaceStorage.ts`, `messageRetention.ts`, `member-actions.tsx`).
 * Who may change what is `@zeke/shared/workspacePermissions`; the server
 * checks it again.
 */

/** What `role` may do on the Workspace settings screen; everyone sees the name and the retention. */
export const workspaceSettingsAbilitiesOf = (role: WorkspaceRole) => ({
  rename: canRenameWorkspace(role),
  linkPreviews: canChangeLinkPreviews(role),
  retention: canChangeMessageRetention(role),
  storage: canSeeStorage(role),
  leave: canLeaveWorkspace(role),
  publicDocLinks: canManagePublicDocLinks(role),
});

export type WorkspaceSettingsAbilities = ReturnType<typeof workspaceSettingsAbilitiesOf>;

/** Whether the workspace shows link previews: on unless an owner or admin turned it off. */
export const linkPreviewsOn = (workspace: Pick<Workspace, "linkPreviews">) =>
  workspace.linkPreviews !== false;

export const linkPreviewsDetail =
  "Cards under messages show the page a link points to. Off: Zeke fetches nothing for this workspace and cards already shown go away; links stay links.";

// ---------------------------------------------------------------------------
// "Keep messages".

/** How long the workspace keeps messages: forever unless chosen, or from a server before it. */
export const workspaceKeepOf = (workspace: Pick<Workspace, "messageRetention">): RetentionChoice =>
  workspace.messageRetention ?? retentionForever;

/** "90 days", "Forever". */
export const retentionLabel = (choice: RetentionChoice) => retentionWords[choice];

/**
 * Whether `next` keeps messages for less time than `current`: only such a
 * choice asks first, since it deletes messages. The choices are listed
 * longest first, so a later one is shorter.
 */
export const isShorterRetention = (current: RetentionChoice, next: RetentionChoice) =>
  retentionChoices.indexOf(next) > retentionChoices.indexOf(current);

export const workspaceRetentionDetail =
  "Older messages and their files are deleted for everyone, in channels, direct messages and notes. A channel can choose its own. Slack keeps its copies.";

export const retentionShorteningNote =
  "A shorter time permanently deletes older messages and their files for everyone. Zeke asks before saving it.";

/** Where a shortening deletes: the workspace, or one channel (its name without `#`). */
export interface RetentionPlace {
  readonly workspaceName: string;
  readonly channelName: string | null;
}

/**
 * The confirmation of a shorter "Keep messages": the desktop dialog's
 * title and body without the estimate's numbers, and its note.
 */
export const retentionConfirmation = (
  place: RetentionPlace,
  keep: RetentionChoice,
  note: string | null,
) => {
  const period = retentionWords[keep].toLowerCase();
  const where =
    place.channelName === null ? `in ${place.workspaceName}` : `in #${place.channelName}`;
  const body = `Messages older than ${period} will be deleted for everyone ${where}, starting within the hour. This can't be undone.`;
  return {
    title:
      place.channelName === null
        ? `Keep messages for ${period}?`
        : `Keep messages in #${place.channelName} for ${period}?`,
    message: note === null ? body : `${body}\n\n${note}`,
    action: "Delete older messages",
  };
};

/** The workspace confirmation's note, as the desktop app's. */
export const workspaceRetentionNote =
  "Channels with their own setting keep it. Slack keeps its own copies of linked channels.";

/** What a channel keeps now, from its own choice and the workspace's current one, never its cached `keep`. */
export const channelKeepOf = (channel: Channel, workspaceKeep: RetentionChoice) =>
  effectiveRetention(channel.messageRetention?.own ?? null, workspaceKeep);

/** A channel's choice: following the workspace (`null`), or one of its own. */
export type ChannelRetentionOption = RetentionChoice | null;

export const channelRetentionOptions: ReadonlyArray<ChannelRetentionOption> = [
  null,
  ...retentionChoices,
];

/** "Workspace setting · Forever", or the choice's words. */
export const channelRetentionOptionLabel = (
  option: ChannelRetentionOption,
  workspaceKeep: RetentionChoice,
) =>
  option === null ? `Workspace setting · ${retentionWords[workspaceKeep]}` : retentionWords[option];

/**
 * Whether the channel's details offer "Keep messages": owners and admins,
 * for a channel the server said what it keeps about (a server before it,
 * or a choice this app does not know, says nothing).
 */
export const canSetChannelRetention = (channel: Channel, role: WorkspaceRole) =>
  canChangeMessageRetention(role) && channel.messageRetention !== undefined;

// ---------------------------------------------------------------------------
// File storage.

/** "38.2 GB" and "400 GB": what the files hold, and the pool. */
export const storageAmountsOf = (storage: WorkspaceStorage) => ({
  used: formatStorageSize(storage.usedBytes),
  limit: formatStorageSize(storage.limitBytes),
});

/** How full the pool is, 0 to 100, for the bar. */
export const storagePercentOf = (storage: WorkspaceStorage) =>
  storage.limitBytes <= 0
    ? 100
    : Math.min(100, Math.max(0, (storage.usedBytes / storage.limitBytes) * 100));

/**
 * How full the pool is in words: "9.6% used", "<1% used" while files hold
 * something but less than one percent, ">99% used" while some space
 * remains above 99%, so a non-empty pool never reads as empty and a
 * non-full pool never reads as full.
 */
export const storageUsedWordsOf = (storage: WorkspaceStorage) => {
  const percent = storagePercentOf(storage);
  if (percent > 0 && percent < 1) {
    return "<1% used";
  }
  if (percent > 99 && percent < 100) {
    return ">99% used";
  }
  return `${String(Math.round(percent * 10) / 10)}% used`;
};

/** The line under the bar: how the pool is made, and what counts. */
export const storageLineOf = (storage: WorkspaceStorage) => {
  const how =
    storage.members <= 1
      ? `${formatStorageSize(storage.limitBytes)} for the workspace.`
      : `${formatStorageSize(storagePoolBytesPerMember)} for each of the ${storage.members} members, shared by the workspace.`;
  return `${how} Copies of Slack files count. Deleting messages frees space.`;
};

/** What VoiceOver reads for the bar: "38.2 / 400 GB, 9.6% used". */
export const storageAccessibilityValue = (storage: WorkspaceStorage) =>
  `${storageUsedOfLimit(storage.usedBytes, storage.limitBytes)}, ${storageUsedWordsOf(storage)}`;

// ---------------------------------------------------------------------------
// Leaving.

/** "1 message", "3 messages". */
const messagesCount = (count: number) => (count === 1 ? "1 message" : `${count} messages`);

/** The confirmation of leaving, with what it drops of the unsent messages. */
export const leaveWorkspaceConfirmation = (workspaceName: string, unsent: number) => ({
  title: `Leave ${workspaceName}?`,
  message:
    unsent === 0
      ? "You lose access to it at once. To come back, you need a new invite."
      : `You lose access to it at once. To come back, you need a new invite. ${messagesCount(unsent)} waiting to send here will be deleted.`,
  action: unsent === 0 ? "Leave" : "Leave anyway",
});

export const ownerCannotLeaveLine =
  "The owner can't leave a workspace. Every workspace keeps its owner.";
