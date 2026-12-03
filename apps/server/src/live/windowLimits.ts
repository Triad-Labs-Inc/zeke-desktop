import {
  reactionToggleLimit,
  reactionToggleWindowSeconds,
  slackDownloadStartLimit,
  slackDownloadWindowSeconds,
} from "@zeke/shared";
import { slackReadsRoomWindowSeconds } from "@zeke/shared/slackReadMarks";

/**
 * The rooms' fixed-window limits, as pure functions: at most `limit`
 * requests of one person per window of `windowSeconds`, the window
 * starting at their first request. The Worker asks the room before the
 * work (`Rooms.admitReaction`, `Rooms.admitLinkPreview`,
 * `Rooms.admitSlackDownload`, `Rooms.admitSlackReads`), since a Worker keeps nothing between
 * requests and the room is the one place of a workspace that does.
 * `Room.ts` keeps the windows in memory only, as it does the connections'
 * rate limits: hibernation starts fresh windows, letting a few more
 * through. Every limit is per person per workspace: someone in many
 * workspaces has a window in each. The link previews' limits are also
 * counted across workspaces, in Postgres (`admitLinkPreviewUserFetch` in
 * `@zeke/db`, asked after the room lets a fetch through).
 */

/** A limit: how many requests per window. */
export interface WindowLimit {
  readonly limit: number;
  readonly windowSeconds: number;
}

/** A person's reactions (`setReaction`): `reactionToggleLimit` per `reactionToggleWindowSeconds`. */
export const reactionLimit: WindowLimit = {
  limit: reactionToggleLimit,
  windowSeconds: reactionToggleWindowSeconds,
};

/** The pages read for a person's link previews (their messages' links). */
export const linkPreviewPageLimit: WindowLimit = { limit: 30, windowSeconds: 300 };

/**
 * The previews' pictures fetched for a person, when the cache does not
 * hold them: more than pages, since one page has an image and an icon and
 * a reader scrolls through many messages.
 */
export const linkPreviewPictureLimit: WindowLimit = { limit: 120, windowSeconds: 300 };

/** What a link preview's fetch is for: a message's page, or a picture a reader asked for. */
export type LinkPreviewFetch = "page" | "picture";

/** The limit of each kind of link preview fetch. */
export const linkPreviewLimits: Readonly<Record<LinkPreviewFetch, WindowLimit>> = {
  page: linkPreviewPageLimit,
  picture: linkPreviewPictureLimit,
};

/** The starts of a person's downloads of Slack files (`slackDownloadLimits.ts`). */
export const slackDownloadStartWindow: WindowLimit = {
  limit: slackDownloadStartLimit,
  windowSeconds: slackDownloadWindowSeconds,
};

/**
 * A person's asks for reads from Slack (`POST …/slack/account/reads`):
 * one per `slackReadsRoomWindowSeconds`, a little shorter than the
 * desktop app's own spacing (`slackReadsFocusSpacingSeconds`, beside it),
 * so an app that asks more often (or a script) costs no Slack call.
 */
export const slackReadsLimit: WindowLimit = {
  limit: 1,
  windowSeconds: slackReadsRoomWindowSeconds,
};

/** One person's window: when it started, and how many requests it took. */
export interface LimitWindow {
  readonly startedAt: number;
  readonly taken: number;
}

/**
 * Counts one request of the person whose window is `window`, at `now`.
 * `allowed: false` means refuse it; a refused request still counts, so a
 * loop that ignores the refusal stays refused until its window ends.
 */
export const admitInWindow = (
  window: LimitWindow | undefined,
  now: number,
  rule: WindowLimit,
): { readonly window: LimitWindow; readonly allowed: boolean } => {
  const next: LimitWindow =
    window === undefined || now - window.startedAt >= rule.windowSeconds * 1000
      ? { startedAt: now, taken: 1 }
      : { startedAt: window.startedAt, taken: window.taken + 1 };
  return { window: next, allowed: next.taken <= rule.limit };
};

/**
 * Admits one request of `key` (a person) in `windows`, forgetting every
 * window that ended, so the map holds at most the people of the last
 * window.
 */
export const admitOf = (
  windows: Map<string, LimitWindow>,
  key: string,
  now: number,
  rule: WindowLimit,
): boolean => {
  for (const [someone, window] of windows) {
    if (now - window.startedAt >= rule.windowSeconds * 1000) {
      windows.delete(someone);
    }
  }
  const admitted = admitInWindow(windows.get(key), now, rule);
  windows.set(key, admitted.window);
  return admitted.allowed;
};
