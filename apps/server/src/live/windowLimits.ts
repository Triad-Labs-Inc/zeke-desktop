import {
  emailInvitesPerWindow,
  emailInviteWindowSeconds,
  reactionToggleLimit,
  reactionToggleWindowSeconds,
  slackDownloadStartLimit,
  slackDownloadWindowSeconds,
} from "@zeke/shared/Server";
import { slackReadsRoomWindowSeconds } from "@zeke/shared/slackReadMarks";

/**
 * The rooms' fixed-window limits, as pure functions: at most `limit`
 * requests of one person per window of `windowSeconds`, the window
 * starting at their first request. The Worker asks the room before the
 * work (`Rooms.admitReaction`, `Rooms.admitLinkPreview`,
 * `Rooms.admitSlackDownload`, `Rooms.admitSlackReads`,
 * `Rooms.admitEmailInvites`), since a Worker keeps nothing between
 * requests and the room is the one place of a workspace that does.
 * `Room.ts` keeps the short per-person windows in memory only (hibernation
 * starts fresh windows), and persists the 1-hour per-workspace
 * `emailInviteLimit` window in `roomState.storage` so hibernation never
 * resets it. The link previews' and email invites' limits are also counted
 * across workspaces in Postgres (`admitLinkPreviewUserFetch` and
 * `createWorkspaceEmailInvites` / `resendWorkspaceInvite` in `@zeke/db`).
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

/**
 * A workspace's email invite sends (batch + manual resends): at most
 * `emailInvitesPerWindow` emails per `emailInviteWindowSeconds`.
 */
export const emailInviteLimit: WindowLimit = {
  limit: emailInvitesPerWindow,
  windowSeconds: emailInviteWindowSeconds,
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
 * Counts a batch of `count` units (such as recipient emails in one batch
 * invite request) against `window`, at `now`. Refuses when `count` would
 * exceed `rule.limit`, without consuming remaining capacity or starting an
 * empty window when nothing is admitted; once `taken >= rule.limit`, every
 * positive batch is refused until the window ends.
 */
export const admitCountInWindow = (
  window: LimitWindow | undefined,
  now: number,
  rule: WindowLimit,
  count: number,
): { readonly window: LimitWindow | undefined; readonly allowed: boolean } => {
  const expired = window === undefined || now - window.startedAt >= rule.windowSeconds * 1000;
  const active = expired ? undefined : window;
  if (count <= 0) {
    return { window: active, allowed: true };
  }
  const taken = active?.taken ?? 0;
  if (taken + count <= rule.limit) {
    return {
      window: { startedAt: active?.startedAt ?? now, taken: taken + count },
      allowed: true,
    };
  }
  return { window: active, allowed: false };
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
