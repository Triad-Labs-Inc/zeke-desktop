import type { CacheDatabase } from "./cacheDatabase.ts";

/**
 * The removals `Cache.ts` could not do yet (a busy file, a full disk),
 * remembered for the run, per account: reads leave out what they name,
 * and every call on the account's file does them first (`apply`). The
 * records are this module's own: `Cache.ts` notes and ends them only
 * through the operations below, which hold the rules of when a newer list
 * cancels a removal.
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
interface PendingRemovals {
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
  /**
   * The only hidden conversations to keep, by workspace: the server's
   * conversations out of the list, from `keepOnlyChannels`. A channel
   * list's save replaces them itself.
   */
  readonly keepOnlyHidden: Map<string, ReadonlySet<string>>;
  /** Removed rows may still be in the write-ahead log: truncate it. */
  checkpoint: boolean;
}

/** What a pending removal does on the account's file. */
type RemovalsOnFile = Pick<
  CacheDatabase,
  "keepOnlyWorkspaces" | "forgetWorkspace" | "forgetChannel" | "keepOnlyChannels"
>;

/** The pending removals of every account, for the run. */
export const makePendingRemovals = () => {
  const pending = new Map<string, PendingRemovals>();

  /** The account's pending removals, made empty when there were none, to note one in. */
  const of = (accountId: string): PendingRemovals => {
    const known = pending.get(accountId);
    if (known !== undefined) {
      return known;
    }
    const created: PendingRemovals = {
      keepOnlyWorkspaces: undefined,
      workspaces: new Set(),
      channels: new Map(),
      keepOnly: new Map(),
      keepOnlyHidden: new Map(),
      checkpoint: false,
    };
    pending.set(accountId, created);
    return created;
  };

  return {
    /**
     * Notes the server's latest list of workspaces, `kept`, before it is
     * saved: a save that is skipped still takes away what it leaves out,
     * and a workspace it names is the person's again, so a removal still
     * pending for it is cancelled now, before the write does the pending
     * removals, or it would take away the history of a workspace the list
     * confirms.
     */
    noteWorkspaceList: (accountId: string, kept: ReadonlySet<string>) => {
      const removals = of(accountId);
      removals.keepOnlyWorkspaces = kept;
      for (const workspaceId of kept) {
        removals.workspaces.delete(workspaceId);
      }
    },

    /**
     * The list `kept` noted by {@link noteWorkspaceList} was saved: a
     * workspace it names is the person's again, and one it leaves out was
     * just removed. A list noted by a later save stays: it is newer.
     */
    workspaceListSaved: (accountId: string, kept: ReadonlySet<string>) => {
      const removals = pending.get(accountId);
      if (removals === undefined) {
        return;
      }
      removals.workspaces.clear();
      if (removals.keepOnlyWorkspaces === kept) {
        removals.keepOnlyWorkspaces = undefined;
      }
    },

    /** As {@link noteWorkspaceList}, for the list of a workspace's channels and hidden DMs. */
    noteChannelList: (
      accountId: string,
      workspaceId: string,
      kept: ReadonlySet<string>,
      keptHidden: ReadonlySet<string>,
    ) => {
      const removals = of(accountId);
      removals.keepOnly.set(workspaceId, kept);
      removals.keepOnlyHidden.set(workspaceId, keptHidden);
      const removedHere = removals.channels.get(workspaceId);
      for (const channelId of kept) {
        removedHere?.delete(channelId);
      }
      for (const channelId of keptHidden) {
        removedHere?.delete(channelId);
      }
      if (removedHere?.size === 0) {
        removals.channels.delete(workspaceId);
      }
    },

    /** As {@link workspaceListSaved}, for the list of a workspace's channels and hidden DMs. */
    channelListSaved: (
      accountId: string,
      workspaceId: string,
      kept: ReadonlySet<string>,
      keptHidden: ReadonlySet<string>,
    ) => {
      const removals = pending.get(accountId);
      if (removals === undefined) {
        return;
      }
      removals.channels.delete(workspaceId);
      if (removals.keepOnly.get(workspaceId) === kept) {
        removals.keepOnly.delete(workspaceId);
      }
      if (removals.keepOnlyHidden.get(workspaceId) === keptHidden) {
        removals.keepOnlyHidden.delete(workspaceId);
      }
    },

    /**
     * Notes the removal of every channel of the workspace but `kept`, and,
     * with `keptHidden`, of every hidden conversation but those
     * (`keepOnlyChannels`).
     */
    keepOnlyChannels: (
      accountId: string,
      workspaceId: string,
      kept: ReadonlySet<string>,
      keptHidden?: ReadonlySet<string>,
    ) => {
      const removals = of(accountId);
      removals.keepOnly.set(workspaceId, kept);
      if (keptHidden === undefined) {
        removals.keepOnlyHidden.delete(workspaceId);
      } else {
        removals.keepOnlyHidden.set(workspaceId, keptHidden);
      }
    },

    /** Notes the removal of a channel. */
    removeChannel: (accountId: string, workspaceId: string, channelId: string) => {
      const removals = of(accountId);
      const channelIds = removals.channels.get(workspaceId) ?? new Set<string>();
      channelIds.add(channelId);
      removals.channels.set(workspaceId, channelIds);
    },

    /** Notes the removal of a workspace. */
    removeWorkspace: (accountId: string, workspaceId: string) => {
      of(accountId).workspaces.add(workspaceId);
    },

    /** Removed rows may still be in the write-ahead log of the account's file: it is to be truncated. */
    markCheckpointDue: (accountId: string) => {
      of(accountId).checkpoint = true;
    },

    /** Whether the account's write-ahead log is to be truncated. */
    checkpointDue: (accountId: string) => pending.get(accountId)?.checkpoint === true,

    /** The account's write-ahead log was truncated. */
    checkpointDone: (accountId: string) => {
      const removals = pending.get(accountId);
      if (removals !== undefined) {
        removals.checkpoint = false;
      }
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
     * Whether a pending removal names the workspace, the hidden
     * conversation `channelId` in it, or a list of the hidden
     * conversations to keep that leaves it out. A pending list of the
     * channels to keep does not: a hidden conversation is never in it.
     */
    isHiddenConversationGone: (accountId: string, workspaceId: string, channelId: string) => {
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
      const keptHidden = removals.keepOnlyHidden.get(workspaceId);
      return (
        removals.channels.get(workspaceId)?.has(channelId) === true ||
        (keptHidden !== undefined && !keptHidden.has(channelId))
      );
    },

    /**
     * Does the account's pending removals, each in its own transaction,
     * and forgets each once done. Throws at the first that fails; the
     * rest stay pending. Sets `outcome.removed` when one took rows away,
     * even if a later one throws: its channels' messages then wait to be
     * deleted (see `withFile` in `Cache.ts`).
     */
    apply: (accountId: string, database: RemovalsOnFile, outcome: { removed: boolean }) => {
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
        const hiddenIds = removals.keepOnlyHidden.get(workspaceId);
        if (
          database.keepOnlyChannels(
            workspaceId,
            Array.from(channelIds),
            hiddenIds === undefined ? undefined : Array.from(hiddenIds),
          )
        ) {
          removed();
        }
        removals.keepOnly.delete(workspaceId);
        removals.keepOnlyHidden.delete(workspaceId);
      }
    },
  };
};
