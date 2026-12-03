/**
 * How a room limits the pages the server reads for each person's link
 * previews in its workspace, as pure functions: at most
 * {@link linkPreviewFetchLimit} reads started per
 * {@link linkPreviewFetchWindowSeconds}. The Worker asks the room before
 * each page it would read for a message (`Rooms.admitLinkPreview`, the
 * message's author's id read from our rows), since a Worker keeps nothing
 * between requests and the room is the one place of a workspace that
 * does. A read refused just shows no preview: the message is never
 * refused. `Room.ts` keeps the windows in memory only, as it does the
 * reactions' (`reactionLimits.ts`): hibernation starts fresh windows,
 * letting a few more through.
 */

/** How many page reads a person may start in a window. */
export const linkPreviewFetchLimit = 30;

/** The window, in seconds. */
export const linkPreviewFetchWindowSeconds = 300;

/** One person's window: when it started, and how many reads it took. */
export interface LinkPreviewWindow {
  readonly startedAt: number;
  readonly taken: number;
}

const windowMilliseconds = linkPreviewFetchWindowSeconds * 1000;

/**
 * Counts one read of the person whose window is `window`, at `now`.
 * `allowed: false` means do not read; a refused read still counts.
 */
export const admitLinkPreview = (
  window: LinkPreviewWindow | undefined,
  now: number,
): { readonly window: LinkPreviewWindow; readonly allowed: boolean } => {
  const next: LinkPreviewWindow =
    window === undefined || now - window.startedAt >= windowMilliseconds
      ? { startedAt: now, taken: 1 }
      : { startedAt: window.startedAt, taken: window.taken + 1 };
  return { window: next, allowed: next.taken <= linkPreviewFetchLimit };
};

/**
 * Admits one read of `userId` in `windows`, forgetting every window that
 * ended, so the map holds at most the people whose previews were read in
 * the last window.
 */
export const admitLinkPreviewOf = (
  windows: Map<string, LinkPreviewWindow>,
  userId: string,
  now: number,
): boolean => {
  for (const [someone, window] of windows) {
    if (now - window.startedAt >= windowMilliseconds) {
      windows.delete(someone);
    }
  }
  const admitted = admitLinkPreview(windows.get(userId), now);
  windows.set(userId, admitted.window);
  return admitted.allowed;
};
