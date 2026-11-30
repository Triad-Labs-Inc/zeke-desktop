import { reactionToggleLimit, reactionToggleWindowSeconds } from "@zeke/shared";

/**
 * How a room limits each person's reaction requests in its workspace
 * (`reactionToggleLimit` per `reactionToggleWindowSeconds`), as pure
 * functions. The Worker asks the room before each reaction's write
 * (`Rooms.admitReaction`), since a Worker keeps nothing between requests
 * and the room is the one place of a workspace that does. `Room.ts` keeps
 * the windows in memory only, as it does the connections' rate limits:
 * hibernation just starts fresh windows, letting a few more through.
 */

/** One person's window: when it started, and how many requests it took. */
export interface ReactionWindow {
  readonly startedAt: number;
  readonly taken: number;
}

const windowMilliseconds = reactionToggleWindowSeconds * 1000;

/**
 * Counts one reaction request of the person whose window is `window`, at
 * `now`. `allowed: false` means refuse it; a refused request still counts,
 * so a loop that ignores the refusal stays refused until its window ends.
 */
export const admitReaction = (
  window: ReactionWindow | undefined,
  now: number,
): { readonly window: ReactionWindow; readonly allowed: boolean } => {
  const next: ReactionWindow =
    window === undefined || now - window.startedAt >= windowMilliseconds
      ? { startedAt: now, taken: 1 }
      : { startedAt: window.startedAt, taken: window.taken + 1 };
  return { window: next, allowed: next.taken <= reactionToggleLimit };
};

/**
 * Admits one request of `userId` in `windows`, forgetting every window
 * that ended, so the map holds at most the people who reacted in the last
 * window.
 */
export const admitReactionOf = (
  windows: Map<string, ReactionWindow>,
  userId: string,
  now: number,
): boolean => {
  for (const [someone, window] of windows) {
    if (now - window.startedAt >= windowMilliseconds) {
      windows.delete(someone);
    }
  }
  const admitted = admitReaction(windows.get(userId), now);
  windows.set(userId, admitted.window);
  return admitted.allowed;
};
