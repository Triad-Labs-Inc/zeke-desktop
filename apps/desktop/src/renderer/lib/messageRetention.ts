import type { MessageRetentionEstimateAnswerEncoded } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import {
  effectiveRetention,
  type RetentionChoice,
  retentionChoices,
  retentionForever,
  retentionWords,
} from "@zeke/shared/messageRetention";

/**
 * The window's rules and words of "Keep messages" (issue #154): Settings ›
 * Messages' History group, a channel's "Keep messages" submenu, the
 * confirmation both open, and the line at the top of a channel's history.
 * The server decides and deletes; these only choose what to ask and say.
 */

/**
 * Whether `next` keeps messages for less time than `current`: only such a
 * choice asks first, since it deletes messages. The choices are listed
 * longest first, so a later one is shorter.
 */
export const isShorterRetention = (current: RetentionChoice, next: RetentionChoice) =>
  retentionChoices.indexOf(next) > retentionChoices.indexOf(current);

/**
 * What a channel keeps now: its own choice, else its workspace's current
 * one (`workspaceKeep`, from the workspaces' view; `undefined` from a
 * server before "Keep messages" reads as forever). A conversation always
 * follows its workspace. `undefined` for a channel the server said nothing
 * about (a server before it).
 *
 * Never the channel's `messageRetention.keep`: the server answered it with
 * that channel list, which is not read again when the workspace's choice
 * changes while another workspace is selected, so it can be stale.
 */
export const channelKeepOf = (
  channel: {
    readonly messageRetention?: { readonly own: RetentionChoice | null } | undefined;
    readonly conversation?: unknown;
  },
  workspaceKeep: RetentionChoice | undefined,
): RetentionChoice | undefined => {
  const workspace = workspaceKeep ?? retentionForever;
  // `null` (or absent) for a channel.
  if (channel.conversation !== undefined && channel.conversation !== null) {
    return workspace;
  }
  return channel.messageRetention === undefined
    ? undefined
    : effectiveRetention(channel.messageRetention.own, workspace);
};

/** "90 days", "Forever": a choice in words, for the select and the menu. */
export const retentionChoiceWords = (choice: RetentionChoice) => retentionWords[choice];

/**
 * The line at the top of a channel's history: "Messages here are kept for
 * 30 days", or `null` for Forever, which says nothing.
 */
export const keptForLineOf = (keep: RetentionChoice | undefined): string | null =>
  keep === undefined || keep === retentionForever
    ? null
    : `Messages here are kept for ${retentionWords[keep].toLowerCase()}`;

/** "1 message", "2,400 messages". */
const count = (amount: number, one: string, many: string) =>
  `${amount.toLocaleString("en-US")} ${amount === 1 ? one : many}`;

/** Where the delete happens, for the confirmation's words. */
export interface RetentionPlace {
  /** The workspace's name. */
  readonly workspaceName: string;
  /** The channel's name, without `#`, for a channel's choice; `null` for the workspace's. */
  readonly channelName: string | null;
}

/** "Keep messages for 90 days?", or "Keep messages in #design for 30 days?". */
export const retentionDialogTitle = (place: RetentionPlace, keep: RetentionChoice) => {
  const period = retentionWords[keep].toLowerCase();
  return place.channelName === null
    ? `Keep messages for ${period}?`
    : `Keep messages in #${place.channelName} for ${period}?`;
};

/** What the confirmation's body says, in parts so the numbers can be bold. */
export interface RetentionDialogBody {
  /** The numbers ("About 2,400 messages and 31 files (1.2 GB)"), or `null` without them. */
  readonly amount: string | null;
  /** The rest of the sentence after them. */
  readonly rest: string;
}

/**
 * The confirmation's body for the estimate as known now: `undefined` while
 * it loads, `EstimateUnknown` when it could not be read (both say it
 * without numbers), else the server's numbers ("More than 100,000 …" when
 * the estimate stopped counting).
 */
export const retentionDialogBody = (
  place: RetentionPlace,
  keep: RetentionChoice,
  estimate: MessageRetentionEstimateAnswerEncoded | undefined,
): RetentionDialogBody => {
  const period = retentionWords[keep].toLowerCase();
  const where =
    place.channelName === null ? `in ${place.workspaceName}` : `in #${place.channelName}`;
  const deleted = `older than ${period} will be deleted for everyone ${where}, starting within the hour. This can't be undone.`;
  // `EstimateUnknown` carries no numbers.
  if (estimate === undefined || !("messages" in estimate)) {
    return { amount: null, rest: `Messages ${deleted}` };
  }
  if (estimate.capped) {
    return {
      amount: `More than ${count(estimate.messages, "message", "messages")}`,
      rest: `and their files ${deleted}`,
    };
  }
  if (estimate.messages === 0 && estimate.files === 0) {
    return {
      amount: null,
      rest: `No messages ${where} are older than ${period} yet. From now on, messages are deleted for everyone once they are older than ${period}.`,
    };
  }
  const messages = count(estimate.messages, "message", "messages");
  const amount =
    estimate.files === 0
      ? `About ${messages}`
      : `About ${messages} and ${count(estimate.files, "file", "files")} (${formatFileSize(estimate.bytes)})`;
  return { amount, rest: deleted };
};
