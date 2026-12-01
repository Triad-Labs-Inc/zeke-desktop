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
  /** A message of files alone: files go to Slack with layer 7. */
  "files-only",
  /**
   * A post that may have reached Slack under the Slack account the
   * author used before: Try again from another account could post it twice.
   */
  "other-account",
] as const;

export type SlackNotSentReason = (typeof slackNotSentReasons)[number];

const isReason = (reason: string): reason is SlackNotSentReason =>
  (slackNotSentReasons as ReadonlyArray<string>).includes(reason);

/** The window's sentence for a reason; an unknown one (a newer server) gets the general one. */
export const slackNotSentSentence = (reason: string | null): string => {
  if (reason === null || !isReason(reason)) {
    return "Slack refused it.";
  }
  switch (reason) {
    case "account":
      return "Connect your Slack again.";
    case "not-in-channel":
      return "You're not in this channel in Slack.";
    case "channel-closed":
      return "The channel is archived in Slack.";
    case "too-long":
      return "It's too long for Slack.";
    case "not-allowed":
      return "Slack doesn't allow this change.";
    case "restricted":
      return "Your Slack workspace's settings don't allow it.";
    case "refused":
      return "Slack refused it.";
    case "unavailable":
      return "Slack is busy, try again later.";
    case "link-off":
      return "This channel no longer syncs with Slack.";
    case "no-thread":
      return "Its thread isn't in Slack.";
    case "files-only":
      return "Files aren't sent to Slack yet.";
    case "other-account":
      return "It may already be in Slack from the Slack account you used before.";
    default:
      return "Slack refused it.";
  }
};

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
    "files-only",
    "other-account",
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
