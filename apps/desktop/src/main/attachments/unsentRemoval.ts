import { maxKeptUploads, NotSignedIn } from "@zeke/shared";
import { Effect, Result, Semaphore } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import { type ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { type AttachmentsState, neededUploads, unsentRemovalMaxCalls } from "./attachmentLists.ts";
import type { Installation } from "./installation.ts";
import type { UploadTokens } from "./uploadTokens.ts";

/**
 * The installation-wide removal of unsent uploads: `Attachments` asks the
 * server to remove every unsent upload this installation started for the
 * person (`Installation`), in every workspace, but those the account's
 * drafts and queued messages still need (`neededUploads`), once per
 * account after start-up, its sign-in or its confirmation. It frees what
 * the record of open uploads cannot know: a crash before an upload was
 * recorded, a start whose answer was lost, a cache file reduced or set
 * aside. It asks again while the answer says some remain, at most
 * `unsentRemovalMaxCalls` times.
 *
 * It forgets no record: the answer only counts, and the server removes
 * only this installation's uploads (an id that could not be kept is new
 * each run, so an older record is not among them). The record's sweep
 * right after (`uploadSweep.ts`) asks about each upload by its id, a 404
 * counting as done.
 *
 * - Never while the queue is unread: the caller has read it.
 * - Never while an upload starts: it holds every permit of `startsLock`,
 *   so a start whose id is not in the state yet is never removed.
 * - Never with more to keep than `maxKeptUploads`: the server would
 *   remove some of them, so the record's own removals and the server's
 *   sweep do it.
 * - It is asked again after a start whose answer may have been lost
 *   (`askAgain`): the server may hold an upload the app never learned
 *   of, which holds one of the person's open uploads until removed.
 * - A call that cannot reach the server waits for the server's next
 *   answer to the account (`takeWaiting`); a 401 waits for `Accounts`;
 *   any other answer (an older server without the route, a refusal) ends
 *   it for this run.
 *
 * Nothing here logs an id: every line is a fixed sentence.
 */

export interface UnsentRemoval {
  /** Asks the server to remove `session`'s person's unsent uploads, but those still needed. */
  remove(session: SignedInSession): Effect.Effect<void>;
  /** Whether it was done to the end for `accountId` since start-up, its sign-in or its confirmation. */
  isDone(accountId: string): boolean;
  /** Only `accountIds` are `signed-in` now: any other is asked again once it is. */
  keepOnly(accountIds: ReadonlySet<string>): void;
  /**
   * Whether the last ask for `accountId` could not reach the server, which
   * is then forgotten: the server's next answer to the account asks again.
   */
  takeWaiting(accountId: string): boolean;
  /**
   * An ask is due again for `accountId`: a start whose answer may have
   * been lost left an upload no record names. It waits for the server's
   * next answer to the account, as an ask that could not reach it does.
   */
  askAgain(accountId: string): void;
}

export const makeUnsentRemoval = (options: {
  /** The drafts now. */
  readonly readState: Effect.Effect<AttachmentsState<unknown>>;
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly installation: Installation["Service"];
  readonly tokens: UploadTokens;
  /** Held while reading what is needed, so a send being queued is among it. */
  readonly sendLock: Semaphore.Semaphore;
  /** Held whole (`startsPermits`) while asking, so no upload starts meanwhile. */
  readonly startsLock: Semaphore.Semaphore;
  readonly startsPermits: number;
}): UnsentRemoval => {
  const { readState, cache, server, installation, tokens, sendLock, startsLock, startsPermits } =
    options;
  // Asked to the end since start-up, the sign-in or the confirmation.
  const done = new Set<string>();
  // Whose last ask could not reach the server.
  const waiting = new Set<string>();

  const remove = (session: SignedInSession) =>
    Effect.gen(function* () {
      const { accountId } = session;
      const needed = yield* Effect.gen(function* () {
        return neededUploads(yield* readState, accountId, yield* cache.unsentMessages(accountId));
      }).pipe(Semaphore.withPermit(sendLock));
      if (needed.size > maxKeptUploads) {
        done.add(accountId);
        return;
      }
      const keep = [...needed];
      for (let call = 1; call <= unsentRemovalMaxCalls; call += 1) {
        const answer = yield* server
          .removeUnsentUploads(session.token, installation.id, keep)
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          const failure = answer.failure;
          if (failure instanceof NotSignedIn) {
            yield* tokens.refused(session);
            return;
          }
          if (failure instanceof ServerUnreachable && failure.reason !== "unexpected-answer") {
            waiting.add(accountId);
            return;
          }
          yield* Effect.logWarning(
            `Removing the unsent uploads on the server failed: ${describeFailure(failure)}`,
          );
          done.add(accountId);
          return;
        }
        if (answer.success.remaining === 0) {
          break;
        }
      }
      done.add(accountId);
    }).pipe(Semaphore.withPermits(startsLock, startsPermits));

  return {
    remove,
    isDone: (accountId) => done.has(accountId),
    keepOnly: (accountIds) => {
      for (const accountId of done) {
        if (!accountIds.has(accountId)) {
          done.delete(accountId);
        }
      }
    },
    takeWaiting: (accountId) => waiting.delete(accountId),
    askAgain: (accountId) => {
      done.delete(accountId);
      waiting.add(accountId);
    },
  };
};
