import type { WorkspaceRole } from "@zeke/shared";
import {
  archiveActionOf,
  canAddPeopleToConversation,
  canChangeMessageRetention,
  canHideConversation,
  canLeaveChannel,
  canPostInChannel,
  canPostInConversation,
  canRenameChannel,
} from "@zeke/shared/workspacePermissions";
import { isArchivedChannel } from "./channelDirectory.ts";
import { type ConversationEntry, isConversation } from "./conversations.ts";
import type { ChannelEntry } from "./useChannels.ts";

/**
 * What the person may do with the channel on screen, as the channel page
 * shows it: each rule of `@zeke/shared/workspacePermissions` asked with
 * what the window knows. The server decides again on every write. No
 * React here, so tests call it directly.
 */

/**
 * Archive or Unarchive, by what the channel is now; `stop-sync-first` for
 * someone who could archive it but for its Slack link (the server refuses
 * it with `syncedChannelArchiveRefusal`).
 */
export type ArchiveChoice = "archive" | "unarchive" | "stop-sync-first";

export interface ChannelPageRules {
  readonly isArchived: boolean;
  /** Each the channel itself where the person may, else `undefined`. */
  readonly renamable: ChannelEntry | undefined;
  readonly leavable: ChannelEntry | undefined;
  /** "Keep messages": a channel's own, for owners and admins, once the server said what it keeps. */
  readonly retainable: ChannelEntry | undefined;
  /** Their own notification setting there: someone in it, never in their notes. */
  readonly notifiable: ChannelEntry | undefined;
  readonly addable: ConversationEntry | undefined;
  readonly hideable: ConversationEntry | undefined;
  readonly archive: ArchiveChoice | null;
  readonly canPost: boolean;
}

export function channelPageRules(
  role: WorkspaceRole,
  channel: ChannelEntry,
  options: {
    /**
     * Whether it is in the sidebar's list: a hidden conversation opened
     * from the DMs list is on screen but not listed, and Hide acts on the
     * list only.
     */
    readonly isListed: boolean;
  },
): ChannelPageRules {
  const conversation = isConversation(channel) ? channel : undefined;
  const kind = conversation === undefined ? "channel" : "conversation";
  const actor = { role, isInChannel: channel.isInChannel, isCreator: channel.isCreator };
  // A conversation is never archived; `isArchivedChannel` reads `archivedAt`.
  const isArchived = isArchivedChannel(channel);
  const archiveRule = {
    kind,
    actor,
    visibility: channel.visibility,
    isGeneral: channel.isGeneral,
    isArchived,
  } as const;
  // Any active link counts, synced now or not, as the server reads it.
  const isSyncedWithSlack = channel.slack !== undefined && channel.slack !== null;
  const archiveAction = archiveActionOf({ ...archiveRule, isSyncedWithSlack });
  const archive: ArchiveChoice | null =
    archiveAction ??
    (isSyncedWithSlack && archiveActionOf({ ...archiveRule, isSyncedWithSlack: false }) !== null
      ? "stop-sync-first"
      : null);
  return {
    isArchived,
    renamable: canRenameChannel({ kind, actor, isGeneral: channel.isGeneral, isArchived })
      ? channel
      : undefined,
    leavable:
      channel.isInChannel && canLeaveChannel({ kind, isGeneral: channel.isGeneral })
        ? channel
        : undefined,
    retainable:
      conversation === undefined &&
      channel.messageRetention !== undefined &&
      canChangeMessageRetention(role)
        ? channel
        : undefined,
    notifiable:
      channel.isInChannel && (conversation === undefined || !conversation.conversation.isNotes)
        ? channel
        : undefined,
    addable:
      conversation !== undefined &&
      canAddPeopleToConversation({
        isNotes: conversation.conversation.isNotes,
        slackPeople: conversation.conversation.slackPeople,
      })
        ? conversation
        : undefined,
    hideable:
      conversation !== undefined &&
      options.isListed &&
      canHideConversation({ isNotes: conversation.conversation.isNotes })
        ? conversation
        : undefined,
    archive,
    canPost:
      canPostInChannel({ isInChannel: channel.isInChannel, isArchived }) &&
      (conversation === undefined || canPostInConversation(conversation.conversation)),
  };
}
