import type { CacheDatabase } from "./cacheDatabase.ts";

/**
 * The removals `Cache.ts` could not do yet (a busy file, a full disk),
 * remembered for the run, per account: reads leave out what they name,
 * and every call on the account's file does them first (`apply`).
 */

/**
 * Removals of one account that could not be done yet, kept in memory for
 * the run (see `Cache.ts`). Each entry leaves only once its own
 * transaction has committed, or once the whole file is gone.
 *
 * What survives a restart: nothing here is written down, since the disk
 * that failed the removal would likely fail that write too. If the disk
 * stays broken until the app quits, the rows are still in the file at the
 * next start and can show again offline until the first load from the
 * server replaces them, or a removal there succeeds. That is accepted:
 * they are what the server showed this same person, on their own
 * computer, and the window treats the cache as a copy the server corrects.
 *
 * The same holds for the kept files whose queue memory holds already
 * (`held` and `heldOnFile` in `queueKeeper.ts`): those sets live in
 * memory only. A kept file whose move to deletion failed is carried over
 * again at the next start, which can bring back a message the person
 * deleted in between, waiting to send again. Accepted: it takes a failed
 * move and a restart in that same window, and a message the server saved
 * already is harmless, since the server keeps one per `clientMessageId`.
 */
export interface PendingRemovals {
  /**
   * The only workspaces to keep: the server's latest list, noted by
   * `saveWorkspaces` before it writes, so a list save that is skipped
   * still takes away what the list leaves out.
   */
  keepOnlyWorkspaces: ReadonlySet<string> | undefined;
  readonly workspaces: Set<string>;
  /** Channels to take away, by workspace. */
  readonly channels: Map<string, Set<string>>;
  /**
   * The only channels to keep, by workspace: from `keepOnlyChannels`, and
   * noted by `saveChannels` before it writes, as for the workspaces.
   */
  readonly keepOnly: Map<string, ReadonlySet<string>>;
  /** Removed rows may still be in the write-ahead log: truncate it. */
  checkpoint: boolean;
}

/** The pending removals of every account, for the run. */
export const makePendingRemovals = () => {
  const pending = new Map<string, PendingRemovals>();

  return {
    /** The account's pending removals, if any. */
    get: (accountId: string) => pending.get(accountId),

    /** The account's pending removals, made empty when there were none, to note one in. */
    of: (accountId: string): PendingRemovals => {
      const known = pending.get(accountId);
      if (known !== undefined) {
        return known;
      }
      const created: PendingRemovals = {
        keepOnlyWorkspaces: undefined,
        workspaces: new Set(),
        channels: new Map(),
        keepOnly: new Map(),
        checkpoint: false,
      };
      pending.set(accountId, created);
      return created;
    },

    /** Forgets the account's pending removals: no file holds anything to remove. */
    delete: (accountId: string) => pending.delete(accountId),

    /** Whether a removal, or a truncation of the log, waits for the account. */
    waits: (accountId: string) => {
      const removals = pending.get(accountId);
      return (
        removals !== undefined &&
        (removals.keepOnlyWorkspaces !== undefined ||
          removals.workspaces.size > 0 ||
          removals.channels.size > 0 ||
          removals.keepOnly.size > 0 ||
          removals.checkpoint)
      );
    },

    /** Whether a pending removal names the workspace, or the channel in it. */
    isHidden: (accountId: string, workspaceId: string, channelId?: string) => {
      const removals = pending.get(accountId);
      if (removals === undefined) {
        return false;
      }
      if (
        removals.workspaces.has(workspaceId) ||
        (removals.keepOnlyWorkspaces !== undefined && !removals.keepOnlyWorkspaces.has(workspaceId))
      ) {
        return true;
      }
      if (channelId === undefined) {
        return false;
      }
      const kept = removals.keepOnly.get(workspaceId);
      return (
        removals.channels.get(workspaceId)?.has(channelId) === true ||
        (kept !== undefined && !kept.has(channelId))
      );
    },

    /**
     * Does the account's pending removals, each in its own transaction,
     * and forgets each once done. Throws at the first that fails; the
     * rest stay pending. Sets `outcome.removed` when one took rows away,
     * even if a later one throws: its channels' messages then wait to be
     * deleted (see `withFile` in `Cache.ts`).
     */
    apply: (accountId: string, database: CacheDatabase, outcome: { removed: boolean }) => {
      const removals = pending.get(accountId);
      if (removals === undefined) {
        return;
      }
      const removed = () => {
        removals.checkpoint = true;
        outcome.removed = true;
      };
      if (removals.keepOnlyWorkspaces !== undefined) {
        if (database.keepOnlyWorkspaces(Array.from(removals.keepOnlyWorkspaces))) {
          removed();
        }
        removals.keepOnlyWorkspaces = undefined;
      }
      // Deleting the entry being visited is safe while iterating a Set or a Map.
      for (const workspaceId of removals.workspaces) {
        if (database.forgetWorkspace(workspaceId)) {
          removed();
        }
        removals.workspaces.delete(workspaceId);
      }
      for (const [workspaceId, channelIds] of removals.channels) {
        for (const channelId of channelIds) {
          if (database.forgetChannel(workspaceId, channelId)) {
            removed();
          }
          channelIds.delete(channelId);
        }
        removals.channels.delete(workspaceId);
      }
      for (const [workspaceId, channelIds] of removals.keepOnly) {
        if (database.keepOnlyChannels(workspaceId, Array.from(channelIds))) {
          removed();
        }
        removals.keepOnly.delete(workspaceId);
      }
    },
  };
};
