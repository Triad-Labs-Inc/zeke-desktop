import type { DocKind } from "@zeke/shared/docRules";
import { Clock, Effect } from "effect";
import type { CacheDatabase } from "./cacheDatabase.ts";
import type { CachedDoc, CachedDocList } from "./cacheDocs.ts";

/**
 * What `Cache` offers for docs, over the statements of `cacheDocs.ts`,
 * apart from `Cache.ts` so that file stays about messages. Every call goes
 * through `Cache.ts`'s own `withFile` and `write`, so the rules there hold
 * here too: nothing fails (a call that cannot be done answers its
 * fallback), a forgotten account's file is never opened, and a workspace
 * whose removal is pending reads as nothing.
 */
export interface DocCacheMethods {
  /** The workspace's docs and folders as last listed, or `undefined` when none was saved. */
  docList(accountId: string, workspaceId: string): Effect.Effect<CachedDocList | undefined>;
  /**
   * Makes the workspace's list the one the server just answered (or the
   * app changed), and takes away the snapshots of docs it no longer has,
   * unless they have unsent edits.
   */
  saveDocList(accountId: string, workspaceId: string, list: CachedDocList): Effect.Effect<void>;
  /** The doc's snapshot and its unsent edits, oldest first; nothing for none. */
  cachedDoc(accountId: string, workspaceId: string, docId: string): Effect.Effect<CachedDoc>;
  /**
   * The kind of the doc its unsent edits are of, kept with them: known
   * even once the doc has left the list. `undefined` when it has none.
   */
  unsentDocKind(
    accountId: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocKind | undefined>;
  /** Names each listed doc's kind (`kinds`, by doc id) on its unsent edits: the list has told them. */
  setUnsentDocKinds(
    accountId: string,
    workspaceId: string,
    kinds: ReadonlyMap<string, DocKind>,
  ): Effect.Effect<void>;
  /** The docs of the workspace with unsent edits. */
  docIdsWithUnsent(accountId: string, workspaceId: string): Effect.Effect<ReadonlyArray<string>>;
  /**
   * Adds an unsent edit, creating the file if needed, and schedules a
   * debounced WAL checkpoint (`checkpoint_fullfsync`, flushed at quit);
   * answers its `seq` (the frame's `clientSeq`), or `undefined` when it could
   * not be written (no file to use, a full disk). `kind` is the doc's.
   */
  appendUnsentDocUpdate(
    accountId: string,
    workspaceId: string,
    docId: string,
    update: Uint8Array,
    kind: DocKind,
  ): Effect.Effect<number | undefined>;
  /** Takes out the doc's unsent edits `seqs`: the room stored them. */
  deleteUnsentDocUpdates(
    accountId: string,
    workspaceId: string,
    docId: string,
    seqs: ReadonlyArray<number>,
  ): Effect.Effect<void>;
  /** Replaces the doc's snapshot (compacted Yjs state). */
  saveDocSnapshot(
    accountId: string,
    workspaceId: string,
    docId: string,
    snapshot: Uint8Array,
  ): Effect.Effect<void>;
  /** Takes away the doc's snapshot and unsent edits; the write-ahead log is truncated after. */
  forgetDoc(accountId: string, workspaceId: string, docId: string): Effect.Effect<void>;
}

/** The parts of `Cache.ts` these methods run through. */
export interface DocCacheFiles {
  readonly withFile: <A>(
    accountId: string,
    options: { readonly create: boolean; readonly fallback: A },
    work: (database: CacheDatabase) => A,
  ) => Effect.Effect<A>;
  /** A write; `work` answers whether it removed rows, so the log is truncated. */
  readonly write: (
    accountId: string,
    create: boolean,
    work: (database: CacheDatabase) => boolean,
  ) => Effect.Effect<void>;
  /**
   * Schedules a debounced WAL checkpoint (`truncateSoon`, flushed at quit with
   * `checkpoint_fullfsync`): used by high-frequency doc edit appends and Acks
   * so typing never stalls synchronously on the disk.
   */
  readonly scheduleCheckpoint: (accountId: string) => Effect.Effect<void>;
  /** Whether a removal of the workspace is pending (`PendingRemovals.isHidden`). */
  readonly isHidden: (accountId: string, workspaceId: string) => boolean;
}

const noCachedDoc: CachedDoc = { snapshot: undefined, unsent: [] };

export const makeDocCache = ({
  withFile,
  write,
  scheduleCheckpoint,
  isHidden,
}: DocCacheFiles): DocCacheMethods => ({
  docList: (accountId, workspaceId) =>
    isHidden(accountId, workspaceId)
      ? Effect.undefined
      : withFile(accountId, { create: false, fallback: undefined }, (database) =>
          database.docs.docList(workspaceId),
        ),
  saveDocList: (accountId, workspaceId, list) =>
    Effect.gen(function* () {
      if (isHidden(accountId, workspaceId)) {
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      // It also takes away the copies of docs no longer listed (`saveDocList`).
      yield* write(accountId, false, (database) =>
        database.docs.saveDocList(workspaceId, list, now),
      );
    }),
  cachedDoc: (accountId, workspaceId, docId) =>
    isHidden(accountId, workspaceId)
      ? Effect.succeed(noCachedDoc)
      : withFile(accountId, { create: false, fallback: noCachedDoc }, (database) =>
          database.docs.cachedDoc(workspaceId, docId),
        ),
  unsentDocKind: (accountId, workspaceId, docId) =>
    isHidden(accountId, workspaceId)
      ? Effect.undefined
      : withFile(accountId, { create: false, fallback: undefined }, (database) =>
          database.docs.unsentKind(workspaceId, docId),
        ),
  setUnsentDocKinds: (accountId, workspaceId, kinds) =>
    isHidden(accountId, workspaceId)
      ? Effect.void
      : withFile(accountId, { create: false, fallback: undefined }, (database) =>
          database.docs.setUnsentKinds(workspaceId, kinds),
        ),
  docIdsWithUnsent: (accountId, workspaceId) =>
    isHidden(accountId, workspaceId)
      ? Effect.succeed([])
      : withFile(accountId, { create: false, fallback: [] }, (database) =>
          database.docs.docIdsWithUnsent(workspaceId),
        ),
  appendUnsentDocUpdate: (accountId, workspaceId, docId, update, kind) =>
    Effect.gen(function* () {
      if (isHidden(accountId, workspaceId)) {
        return undefined;
      }
      const now = yield* Clock.currentTimeMillis;
      const seq = yield* withFile(
        accountId,
        { create: true, fallback: undefined as number | undefined },
        (database) => database.docs.appendUnsent(workspaceId, docId, update, now, kind),
      );
      if (seq !== undefined) {
        yield* scheduleCheckpoint(accountId);
      }
      return seq;
    }),
  deleteUnsentDocUpdates: (accountId, workspaceId, docId, seqs) =>
    seqs.length === 0
      ? Effect.void
      : withFile(accountId, { create: false, fallback: false }, (database) =>
          database.docs.deleteUnsent(workspaceId, docId, seqs),
        ).pipe(
          Effect.flatMap((removed) => (removed ? scheduleCheckpoint(accountId) : Effect.void)),
        ),
  saveDocSnapshot: (accountId, workspaceId, docId, snapshot) =>
    Effect.gen(function* () {
      if (isHidden(accountId, workspaceId)) {
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      yield* write(accountId, false, (database) => {
        database.docs.saveSnapshot(workspaceId, docId, snapshot, now);
        return false;
      });
    }),
  forgetDoc: (accountId, workspaceId, docId) =>
    write(accountId, false, (database) => database.docs.forgetDoc(workspaceId, docId)),
});

/**
 * For `Cache.disabled`: no file, so reads find nothing and writes do
 * nothing; an unsent edit gets no `seq` (the doc's sync keeps it in
 * memory for the session).
 */
export const disabledDocCache: DocCacheMethods = {
  docList: () => Effect.undefined,
  saveDocList: () => Effect.void,
  cachedDoc: () => Effect.succeed(noCachedDoc),
  unsentDocKind: () => Effect.undefined,
  setUnsentDocKinds: () => Effect.void,
  docIdsWithUnsent: () => Effect.succeed([]),
  appendUnsentDocUpdate: () => Effect.undefined,
  deleteUnsentDocUpdates: () => Effect.void,
  saveDocSnapshot: () => Effect.void,
  forgetDoc: () => Effect.void,
};
