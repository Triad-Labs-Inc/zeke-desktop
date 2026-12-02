/**
 * Why something a person wrote in a channel synced with Slack did not
 * reach Slack (`slack_outbound.failure`), and what the window says about
 * it. The server stores the reason on the job; a message read by its
 * author carries the newest one (`Message.slackNotSentReason`). This file
 * imports nothing, so the window can use it without pulling in Effect.
 */

/** Every reason, as the database's check takes them. */
export const slackNotSentReasons = [
  /** The author's Slack account is gone, dead, or lacks a scope: connect again. */
  "account",
  /** Slack says the author is not in the channel. */
  "not-in-channel",
  /** The Slack channel is archived or closed. */
  "channel-closed",
  /** Longer than Slack takes once written as Slack's text. */
  "too-long",
  /** Slack does not let the author change that message (its edit window, its rules). */
  "not-allowed",
  /**
   * A setting of the Slack workspace refuses it (`restricted_action`,
   * which includes who may use `@channel` and `@here`, or a reply sent to
   * the channel too, `cant_broadcast_message`).
   */
  "restricted",
  /** Any other refusal of Slack's. */
  "refused",
  /** Slack could not be reached, or did not answer in time. */
  "unavailable",
  /** The channel stopped syncing with Slack before it went. */
  "link-off",
  /** A reply whose thread's first message is not in Slack. */
  "no-thread",
  /**
   * A message of files alone, given by an earlier version before files
   * went to Slack: never given now, kept so a stored code keeps its
   * meaning. Try again sends its files.
   */
  "files-only",
  /**
   * A post that may have reached Slack under the Slack account the
   * author used before: Try again from another account could post it twice.
   */
  "other-account",
  /**
   * Slack refused one of the message's files (its type, its size, a
   * workspace's rule): the same file would be refused again.
   */
  "file-refused",
  /**
   * Zeke Sync could not post, change or look for it for its author: the
   * bot is no longer approved or in the channel, or the bot is turned off
   * on the server. Try again decides again who posts a message that never
   * went: as the author once they connect their Slack.
   */
  "bot",
] as const;

export type SlackNotSentReason = (typeof slackNotSentReasons)[number];

const isReason = (reason: string): reason is SlackNotSentReason =>
  (slackNotSentReasons as ReadonlyArray<string>).includes(reason);

/** Each reason's sentence in the window. */
const sentences: Readonly<Record<SlackNotSentReason, string>> = {
  account: "Connect your Slack again.",
  "not-in-channel": "You're not in this channel in Slack.",
  "channel-closed": "The channel is archived in Slack.",
  "too-long": "It's too long for Slack.",
  "not-allowed": "Slack doesn't allow this change.",
  restricted: "Your Slack workspace's settings don't allow it.",
  refused: "Slack refused it.",
  unavailable: "Slack is busy, try again later.",
  "link-off": "This channel no longer syncs with Slack.",
  "no-thread": "Its thread isn't in Slack.",
  "files-only": "Its files weren't sent to Slack.",
  "other-account": "It may already be in Slack from the Slack account you used before.",
  "file-refused":
    "Slack refused a file in this message. Delete the message and send it again without that file.",
  bot: "Zeke Sync can't post here now. Connect your Slack, or ask an admin to add Zeke Sync.",
};

/** The window's sentence for a reason; an unknown one (a newer server) gets the general one. */
export const slackNotSentSentence = (reason: string | null): string =>
  reason !== null && isReason(reason) ? sentences[reason] : sentences.refused;

/**
 * Whether Try again can help: not for what only a change in Slack, or a
 * later version of Zeke, would fix. An unknown reason offers it.
 */
export const slackRetryHelps = (reason: string | null): boolean =>
  reason === null ||
  !isReason(reason) ||
  ![
    "channel-closed",
    "too-long",
    "not-allowed",
    "restricted",
    "link-off",
    "other-account",
    "file-refused",
  ].includes(reason);

/**
 * A reason as the desktop app's cache keeps it, in its `slack_not_sent`
 * column: 0 for none, 1 for not sent with no reason it knows, then each
 * reason's place in {@link slackNotSentReasons} plus 2. Append new
 * reasons at the end: a stored number must keep its meaning.
 */
export const slackNotSentCode = (notSent: boolean, reason: string | null): number => {
  if (!notSent) {
    return 0;
  }
  const index =
    reason === null ? -1 : (slackNotSentReasons as ReadonlyArray<string>).indexOf(reason);
  return index < 0 ? 1 : index + 2;
};

/** {@link slackNotSentCode} read back: `undefined` for not "not sent". */
export const slackNotSentOfCode = (
  code: unknown,
): { readonly reason: SlackNotSentReason | null } | undefined => {
  if (typeof code !== "number" || !Number.isInteger(code) || code <= 0) {
    return undefined;
  }
  return { reason: slackNotSentReasons[code - 2] ?? null };
};
