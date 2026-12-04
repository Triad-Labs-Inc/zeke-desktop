import type { DraftPlace } from "@zeke/shared";
import { Effect, Result, type Scope, Semaphore } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import type { Cache } from "../cache/Cache.ts";
import type { OpenUpload } from "../cache/cacheDatabase.ts";
import type { ServerApi } from "../ServerApi.ts";
import {
  type AttachmentsState,
  removalOutcome,
  removalsAtOnce,
  sweepMaxRemovals,
  uploadsToRemove,
} from "./attachmentLists.ts";
import type { UnsentRemoval } from "./unsentRemoval.ts";
import type { UploadTokens } from "./uploadTokens.ts";

/**
 * Removing uploads nothing will send, one by one, and the sweep of the
 * record of open uploads. Each upload not sent holds one of the person's
 * open uploads on the server until it is removed.
 *
 * Every upload started is recorded in the account's cache file
 * (`Cache.recordOpenUpload`, ids only) until it is sent, removed, or gone
 * on the server. The sweep ({@link UploadSweep.sweep}) removes every
 * recorded upload no draft and no queued message needs
 * (`uploadsToRemove`), at most `sweepMaxRemovals` at a time: once per
 * account after start-up, a sign-in or the account confirmed again
 * (`sweepIfDue`), after the connection comes back from a failed one, and
 * after every change of the send queue. Before the record, it asks the
 * server for the installation-wide removal when that is due
 * (`unsentRemoval.ts`). Not while the account's queue may hold messages
 * this run has not read (`Cache.queueUnread`): their files would look
 * unneeded. It goes on with the rest only while a run forgets some record,
 * so records the disk will not let go (busy, full) are not asked about
 * again and again.
 *
 * A failed removal keeps or forgets its record by `removalOutcome`. One
 * sweep per account runs at a time, and one more after it when asked
 * meanwhile (`coalesced`).
 *
 * Nothing here logs an id or a name.
 */

export interface UploadSweep {
  /**
   * Asks the server to remove `uploads` of `session`'s account, a few at a
   * time, and forgets the record of each it removed or no longer holds.
   * Returns whether one waits for the connection or a sign-in, kept to be
   * removed later.
   */
  removeOnServer(
    session: SignedInSession,
    uploads: ReadonlyArray<OpenUpload>,
  ): Effect.Effect<boolean>;
  /**
   * Removes the upload `fileId` of `place` from the server, if the account
   * can still ask, and waits for it. Returns how it ended
   * (`removalOutcome`): `done` also when the server no longer holds it (a
   * 404); `wait` or `sign-in` when it is kept in the record for the next
   * sweep, `sign-in` also when the account cannot ask now.
   */
  removeNow(place: DraftPlace, fileId: string): Effect.Effect<RemovalOutcome>;
  /** The same, in the background. */
  removeSoon(place: DraftPlace, fileId: string): Effect.Effect<void>;
  /** Sweeps `accountId`'s record, in the background (`coalesced`). */
  sweep(accountId: string): Effect.Effect<void>;
  /** Sweeps `accountId` unless it was swept to the end since start-up, its sign-in or its confirmation. */
  sweepIfDue(accountId: string): Effect.Effect<void>;
  /** Only `accountIds` are `signed-in` now: any other is swept again once it is. */
  keepOnly(accountIds: ReadonlySet<string>): void;
}

export type RemovalOutcome = ReturnType<typeof removalOutcome>;

export const makeUploadSweep = (options: {
  /** The drafts now. */
  readonly readState: Effect.Effect<AttachmentsState<unknown>>;
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly tokens: UploadTokens;
  readonly unsentRemoval: UnsentRemoval;
  /** Held while reading what is needed, so a send being queued is among it. */
  readonly sendLock: Semaphore.Semaphore;
  readonly coalesced: (key: string, effect: Effect.Effect<void>) => Effect.Effect<void>;
  readonly scope: Scope.Scope;
}): UploadSweep => {
  const { readState, cache, server, tokens, unsentRemoval, sendLock, coalesced, scope } = options;
  // The accounts swept to the end since start-up, their sign-in, or their
  // confirmation; one that stopped on the connection or a 401 is not.
  const swept = new Set<string>();

  /** Each of `uploads` removed, with how it ended, in their order. */
  const removeEach = (session: SignedInSession, uploads: ReadonlyArray<OpenUpload>) =>
    Effect.gen(function* () {
      const outcomes = yield* Effect.forEach(
        uploads,
        (upload) =>
          server
            .removeFileUpload(session.token, upload.workspaceId, upload.channelId, upload.fileId)
            .pipe(
              Effect.result,
              Effect.map((result) =>
                Result.isSuccess(result) ? ("done" as const) : removalOutcome(result.failure),
              ),
            ),
        { concurrency: removalsAtOnce },
      );
      yield* cache.forgetOpenUploads(
        session.accountId,
        uploads.filter((_, index) => outcomes[index] === "done").map((upload) => upload.fileId),
      );
      if (outcomes.includes("sign-in")) {
        yield* tokens.refused(session);
      }
      return outcomes;
    });

  const removeOnServer = (session: SignedInSession, uploads: ReadonlyArray<OpenUpload>) =>
    removeEach(session, uploads).pipe(
      Effect.map((outcomes) => outcomes.some((outcome) => outcome !== "done")),
    );

  const removeNow = (place: DraftPlace, fileId: string) =>
    Effect.gen(function* () {
      const session = yield* tokens.sessionFor(place.accountId, true);
      if (session === undefined) {
        return "sign-in" as const;
      }
      const [outcome = "done"] = yield* removeEach(session, [
        { workspaceId: place.workspaceId, channelId: place.channelId, fileId },
      ]);
      if (outcome !== "done") {
        // Kept in the record; the next sweep of the account tries again.
        swept.delete(place.accountId);
      }
      return outcome;
    });

  const sweep = (accountId: string): Effect.Effect<void> =>
    coalesced(
      `sweep ${accountId}`,
      Effect.gen(function* () {
        const session = yield* tokens.sessionFor(accountId, false);
        if (session === undefined || tokens.isSigningOut(session.token)) {
          return;
        }
        // Read first: the first read of the file this run reads its queue,
        // which `queueUnread` then counts.
        yield* cache.unsentMessages(accountId);
        if (yield* cache.queueUnread(accountId)) {
          return;
        }
        if (!unsentRemoval.isDone(accountId)) {
          yield* unsentRemoval.remove(session);
        }
        const records = yield* cache.openUploads(accountId);
        // Read after the records, under the send's lock: an upload
        // recorded or queued meanwhile is among what they hold.
        const leftovers = yield* Effect.gen(function* () {
          return uploadsToRemove(
            records,
            yield* readState,
            accountId,
            yield* cache.unsentMessages(accountId),
          );
        }).pipe(Semaphore.withPermit(sendLock));
        const batch = leftovers.slice(0, sweepMaxRemovals);
        const left = batch.length > 0 && (yield* removeOnServer(session, batch));
        if (left || leftovers.length > batch.length) {
          swept.delete(accountId);
          if (!left && (yield* cache.openUploads(accountId)).length < records.length) {
            yield* sweep(accountId);
          }
        } else {
          swept.add(accountId);
        }
      }),
    );

  return {
    removeOnServer,
    removeNow,
    removeSoon: (place, fileId) =>
      Effect.forkIn(removeNow(place, fileId), scope).pipe(Effect.asVoid),
    sweep,
    sweepIfDue: (accountId) =>
      swept.has(accountId) && unsentRemoval.isDone(accountId) ? Effect.void : sweep(accountId),
    keepOnly: (accountIds) => {
      for (const accountId of swept) {
        if (!accountIds.has(accountId)) {
          swept.delete(accountId);
        }
      }
    },
  };
};
