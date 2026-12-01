/**
 * Why a Slack history copy stopped before it was done, for the database's
 * check (`slack_history_copies.failure` in `packages/db/src/schema.ts`)
 * and the Schema the window reads (`SlackHistoryFailure` in
 * `Channels.ts`):
 *
 * - `unlinked`: its link was turned off (an unlink, a disconnect, another
 *   link taking the Slack channel, a connection to another Slack
 *   workspace);
 * - `slack-channel-closed`: its Slack channel was deleted (an archived one,
 *   or one a read did not see, only makes the copy wait).
 *
 *   Linking the same pair again resumes a copy stopped for either.
 *
 * - `now-private`: the Slack channel became private while linked to a
 *   public Zeke channel, so its link was turned off;
 * - `no-room`: the channel was linked too many times to reserve the
 *   copy's sequences;
 * - `bad-data`: Slack sent something the database refuses to store.
 *
 *   These are for good.
 */
export const slackHistoryFailures = [
  "no-room",
  "now-private",
  "unlinked",
  "slack-channel-closed",
  "bad-data",
] as const;

/**
 * Why a copy still to do is not moving now (`waiting`); it goes on by
 * itself once that ends:
 *
 * - `rate-limited`: Slack asked it to wait (or a live read waits for the
 *   same method, and live reads go first);
 * - `no-reader`: nobody connected can read the channel in Slack;
 * - `archived`: the Slack channel is archived, or the last read did
 *   not see it;
 * - `starting`: the link has not read the channel's newest message in
 *   Slack yet (its boundary), so the copy cannot start.
 */
export const slackHistoryWaitings = ["rate-limited", "no-reader", "archived", "starting"] as const;
