/**
 * Why a Slack history copy stopped before it was done, for the database's
 * check (`slack_history_copies.failure` in `packages/db/src/schema.ts`)
 * and the Schema the window reads (`SlackHistoryFailure` in
 * `Channels.ts`):
 *
 * - `unlinked`: its link was turned off (an unlink, a disconnect, another
 *   link taking the Slack channel, a connection to another Slack
 *   workspace);
 * - `slack-channel-closed`: its Slack channel was archived, deleted or
 *   could no longer be seen.
 *
 *   Linking the same pair again resumes a copy stopped for either.
 *
 * - `now-private`: the Slack channel became private while linked to a
 *   public Zeke channel, so its link was turned off;
 * - `no-room`: the channel was linked too many times to reserve the
 *   copy's sequences.
 *
 *   Both are for good.
 */
export const slackHistoryFailures = [
  "no-room",
  "now-private",
  "unlinked",
  "slack-channel-closed",
] as const;

export type SlackHistoryFailureReason = (typeof slackHistoryFailures)[number];
