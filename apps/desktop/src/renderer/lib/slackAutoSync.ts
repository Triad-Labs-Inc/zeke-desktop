import { channelNameFromSlack, channelNameMaxLength } from "@zeke/shared/channelNames";

/**
 * The window's rules and words for "Auto-sync new channels" (Settings ›
 * Slack): how long a channel auto-sync linked is tagged "New from Slack",
 * the name "Create as a new channel" starts from, and the switch's line.
 */

/** How long a channel auto-sync linked shows "New from Slack" on the Channels tab. */
export const newFromSlackMillis = 7 * 24 * 60 * 60 * 1000;

/** Whether a channel auto-sync linked at `at` (ISO 8601) is still "New from Slack" at `now`. */
export const isNewFromSlack = (at: string, now: Date = new Date()) => {
  const linkedAt = Date.parse(at);
  return Number.isFinite(linkedAt) && now.getTime() - linkedAt < newFromSlackMillis;
};

/**
 * The name "Create as a new channel" offers first for a held channel
 * whose name `taken` is: the same with "-2", within a channel name's
 * length. The admin can type any other.
 */
export const suggestedNewName = (taken: string) => {
  const suffix = "-2";
  return `${channelNameFromSlack(taken).slice(0, channelNameMaxLength - suffix.length)}${suffix}`;
};

/**
 * What the "New Slack channels" row says. To an owner or admin (`canChange`),
 * both rules and that it is on by default; to anyone else, whether it is on
 * and who decides.
 */
export const autoSyncLine = ({
  on,
  canChange,
  connectedByName,
}: {
  on: boolean;
  canChange: boolean;
  connectedByName: string | null;
}) => {
  if (!canChange) {
    return on
      ? "New Slack channels get a channel in Zeke by themselves. Managed by admins."
      : "Off. Managed by admins.";
  }
  const connector = connectedByName ?? "the person who connected Slack";
  return `Every new public channel in Slack, and every channel ${connector} creates or joins there, private ones too, gets a channel in Zeke by itself. On by default.`;
};
