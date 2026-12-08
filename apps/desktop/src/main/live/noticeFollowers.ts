import type { LiveNotice } from "@zeke/shared";
import { Effect } from "effect";

/**
 * A notice a connection heard, or `caught-up` once its catch-up after it
 * opened or passed a check answered (a notice may have been lost), with
 * the connection's account and workspace.
 */
export interface HeardNotice {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly notice: LiveNotice | "caught-up";
}

/**
 * Those that hear every notice and catch-up (`Live.followNotices`): each
 * runs in the connection's fiber, so it must not wait, and forks its work.
 */
export const makeNoticeFollowers = () => {
  const followers: Array<(heard: HeardNotice) => Effect.Effect<void>> = [];
  return {
    follow: (follower: (heard: HeardNotice) => Effect.Effect<void>) =>
      Effect.sync(() => {
        followers.push(follower);
      }),
    tell: (heard: HeardNotice) =>
      Effect.forEach(followers, (follower) => follower(heard), { discard: true }),
  };
};
