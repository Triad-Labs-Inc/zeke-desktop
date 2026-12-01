import { slackDownloadStartLimit, slackDownloadWindowSeconds } from "@zeke/shared";

/**
 * How a room limits each person's downloads of Slack files left in Slack
 * in its workspace, as pure functions: at most `slackDownloadStartLimit`
 * starts per `slackDownloadWindowSeconds`, and one download at a time per
 * person and file. The Worker asks the room before reading Slack
 * (`Rooms.admitSlackDownload`) and tells it when the stream ends or is
 * cancelled (`Rooms.releaseSlackDownload`).
 *
 * Why the room, in memory, and not Postgres: "on its way" lasts as long
 * as the stream, which can be minutes, and a Worker cannot hold a
 * database lock across a response; and the room is the one place of a
 * workspace that outlives a request, already counting reactions the same
 * way (`reactionLimits.ts`). Both counts cost one call to the room per
 * start and one per end, and nothing in the database. A room may be
 * evicted from memory between events, which forgets the counts and lets a
 * few more through; a loop of requests keeps it awake, which is when the
 * counts matter.
 *
 * A download on its way holds a lease named by an id the Worker makes, so
 * a late release of one lease never ends a newer one. The Worker may never
 * release (a deploy cut the stream, the release could not reach the room):
 * a lease then ends by itself after `slackDownloadLeaseMinutes`. A stream
 * longer than that lets the same file start again, which the rate still
 * bounds.
 */

/** How long a download holds its lease when nothing releases it. */
export const slackDownloadLeaseMinutes = 15;

const windowMilliseconds = slackDownloadWindowSeconds * 1000;
const leaseMilliseconds = slackDownloadLeaseMinutes * 60 * 1000;

/** One person's window: when it started, and how many starts it took. */
interface StartWindow {
  readonly startedAt: number;
  readonly taken: number;
}

/** A download on its way: its lease's id, and when the lease ends by itself. */
interface Lease {
  readonly leaseId: string;
  readonly endsAt: number;
}

/** A room's counts, kept in memory only. */
export interface SlackDownloadLimits {
  /** By user id. */
  readonly windows: Map<string, StartWindow>;
  /** By {@link leaseKeyOf}. */
  readonly onTheirWay: Map<string, Lease>;
}

export const noSlackDownloads = (): SlackDownloadLimits => ({
  windows: new Map(),
  onTheirWay: new Map(),
});

/** What the Worker names a download by: whose, which file, and its lease. */
export interface SlackDownloadLease {
  readonly userId: string;
  /** The channel, message and position of the file, as the Worker writes them. */
  readonly fileKey: string;
  readonly leaseId: string;
}

const leaseKeyOf = (lease: SlackDownloadLease) => `${lease.userId} ${lease.fileKey}`;

/**
 * Counts one start of `lease.userId` at `now` and answers whether it may
 * go: within their rate, and with no download of the same file of theirs
 * on its way. A refused start still counts, so a loop that ignores the
 * refusal stays refused until its window ends. An admitted one holds its
 * lease until {@link releaseSlackDownloadOf} or until it ends by itself.
 * Forgets every window and lease that ended, so the maps hold only what
 * is current.
 */
export const admitSlackDownloadOf = (
  limits: SlackDownloadLimits,
  lease: SlackDownloadLease,
  now: number,
): boolean => {
  for (const [someone, window] of limits.windows) {
    if (now - window.startedAt >= windowMilliseconds) {
      limits.windows.delete(someone);
    }
  }
  for (const [key, held] of limits.onTheirWay) {
    if (now >= held.endsAt) {
      limits.onTheirWay.delete(key);
    }
  }
  const window = limits.windows.get(lease.userId);
  const next: StartWindow =
    window === undefined
      ? { startedAt: now, taken: 1 }
      : { startedAt: window.startedAt, taken: window.taken + 1 };
  limits.windows.set(lease.userId, next);
  const key = leaseKeyOf(lease);
  if (next.taken > slackDownloadStartLimit || limits.onTheirWay.has(key)) {
    return false;
  }
  limits.onTheirWay.set(key, { leaseId: lease.leaseId, endsAt: now + leaseMilliseconds });
  return true;
};

/** Ends `lease`, if it is still the one held for its person and file. */
export const releaseSlackDownloadOf = (
  limits: SlackDownloadLimits,
  lease: SlackDownloadLease,
): void => {
  const key = leaseKeyOf(lease);
  if (limits.onTheirWay.get(key)?.leaseId === lease.leaseId) {
    limits.onTheirWay.delete(key);
  }
};
