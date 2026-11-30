import {
  type AttachmentsSendOutcome,
  type AttachmentsView,
  detectFileKind,
  type DraftPlace,
  filePreviewMaxSize,
  isPreviewKind,
  maxKeptUploads,
  NotSignedIn,
  piecesOf,
} from "@zeke/shared";
import { Context, Deferred, Effect, FiberMap, Layer, Ref, Result, Schema, Semaphore } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { OpenUpload } from "../cache/cacheDatabase.ts";
import { isSameChannel } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { Messages, type PreparedSend } from "../messages/Messages.ts";
import { sendRetryPause } from "../messages/sendQueue.ts";
import { type FileCallFailure, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  type TokenDoubts,
  tokenWorked,
} from "../tokenDoubts.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { Installation } from "./installation.ts";
import {
  type Attachment,
  attachmentIn,
  attachmentsViewOf,
  type AttachmentsState,
  canSendChosen,
  classifyUploadFailure,
  draftKeyOf,
  draftOf,
  failedWith,
  isUsableStart,
  neededUploads,
  type LeftOut,
  type NewAttachment,
  noAttachments,
  previewSourceMaxSize,
  previewWaitMillis,
  progressPushInterval,
  removalOutcome,
  removalsAtOnce,
  sendableIds,
  sendReadiness,
  startedOver,
  sweepMaxRemovals,
  tooManyUploadsPause,
  unsentRemovalMaxCalls,
  uploadsAtOnce,
  uploadsToRemove,
  type WaitReason,
  waitingFor,
  withAdded,
  withAttachment,
  withDraft,
  withoutAttachment,
  withoutDrafts,
  withQueuedNow,
  withReread,
  withSendEnded,
  withSendEndedTaken,
} from "./attachmentLists.ts";
import {
  checkPasted,
  checkPath,
  type CheckedPath,
  readPiece,
  readWhole,
  SourceUnreadable,
} from "./attachmentSources.ts";

/**
 * The files attached in the message boxes: each draft's attachments, their
 * uploads, and sending them with a message (`attachmentLists.ts` holds the
 * rules and their reasons). The drafts are in memory: a quit forgets them.
 * Each upload not sent holds one of the person's open uploads on the
 * server, so every one it will not send is removed there: a file taken
 * out, a draft dropped while the account can still ask, and, at a clean
 * quit, the drafts' uploads (`removeUnsentUploads`, never waited for).
 *
 * Every upload started is recorded in the account's cache file
 * (`Cache.recordOpenUpload`, ids only) until it is sent, removed, or gone
 * on the server. A sweep (`sweep`) removes every recorded upload that no
 * draft and no queued message needs (`uploadsToRemove`): once per account
 * after start-up, a sign-in or the account confirmed again, after the
 * connection comes back from a failed one, and after every change of the
 * send queue (a queued message with files deleted, or refused for its
 * files). So what a crash, a quit or a lost connection left is removed at
 * the next start. Signing out removes all of the account's recorded
 * uploads before its session ends (`Accounts.beforeSignOut`), since its
 * file goes with it. What none of that reaches, the server's sweep removes
 * a day after the upload started.
 *
 * Every request is made here, with the account's `signed-in` token: the
 * window never holds one, and names attachments only by the ids made here.
 * It follows `Accounts`, `Workspaces` and `Channels` to drop the drafts of
 * an account signed out or a channel or workspace gone, and hears from
 * `Messages` when the server answered an account's call (`followReachable`)
 * to start the uploads that waited for the connection. A send with files
 * goes into `Messages`' send queue (`prepareSend`, `queuePrepared`) once
 * its files are ready. None of those depend on it.
 *
 * Nothing here logs a file's name, a path, an id or bytes: every log line
 * is a fixed sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class AttachmentsListener extends Context.Service<
  AttachmentsListener,
  { changed(view: AttachmentsView): Effect.Effect<void> }
>()("@zeke/desktop/AttachmentsListener") {}

/** The system's file chooser: the paths the person chose, none when they cancelled. */
export class FileChooser extends Context.Service<
  FileChooser,
  { readonly choose: Effect.Effect<ReadonlyArray<string>> }
>()("@zeke/desktop/FileChooser") {}

/**
 * A file the window hands over: a path the preload read from a dropped or
 * pasted `File`, bytes pasted with no file behind them (`bytes` only
 * when `size` is within `maxFileSize`), or one past the cap of
 * `maxFilesPerMessage` the preload did not read, only counted.
 */
export type HandedFile =
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "past-cap" }
  | {
      readonly kind: "bytes";
      readonly name: string;
      readonly size: number;
      readonly bytes: Uint8Array | null;
    };

/** The answer to a send with files: what became of it, and the message's id when it was taken. */
export interface AttachmentsSendResult {
  readonly outcome: AttachmentsSendOutcome;
  readonly clientMessageId: string | null;
}

const sendResult = (
  outcome: AttachmentsSendOutcome,
  clientMessageId: string | null,
): AttachmentsSendResult => ({ outcome, clientMessageId });

/** The server answered a start this app cannot follow (`isUsableStart`); the upload is removed. */
class UnusableStart extends Schema.TaggedError<UnusableStart, { readonly brand: unique symbol }>()(
  "UnusableStart",
  {},
) {}

/** A failure of one upload's calls, or of reading its file. */
type UploadFailure = FileCallFailure | SourceUnreadable | UnusableStart;

/** An upload whose attachment was removed meanwhile, which stops quietly. */
class AttachmentGone extends Schema.TaggedError<
  AttachmentGone,
  { readonly brand: unique symbol }
>()("AttachmentGone", {}) {}

const makeAttachments = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const channels = yield* Channels;
  const workspaces = yield* Workspaces;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const listener = yield* AttachmentsListener;
  const chooser = yield* FileChooser;
  const cache = yield* Cache;
  const installation = yield* Installation;
  const scope = yield* Effect.scope;
  // One sweep per account at a time, and one more after it when asked meanwhile.
  const coalesced = yield* makeCoalesced(scope);
  // The accounts swept to the end since start-up, their sign-in, or their
  // confirmation (`sweep`); one that stopped on the connection or a 401 is not.
  const swept = new Set<string>();
  // The accounts whose unsent uploads the server was asked to remove, to
  // the end, since start-up, their sign-in, or their confirmation
  // (`removeUnsentOnServer`); cleared with `swept` for an account that is
  // not `signed-in`.
  const serverSwept = new Set<string>();
  // The accounts whose last such ask could not reach the server: the next
  // answer the server gives the account asks again (`serverAnswered`).
  const serverSweepWaiting = new Set<string>();

  const state = yield* Ref.make<AttachmentsState<PreparedSend>>(noAttachments);
  // Each attachment's upload, by its id, while one runs or waits its turn.
  const jobs = yield* FiberMap.make<string>();
  // At most `uploadsAtOnce` uploads send at once over the whole app.
  const slots = yield* Semaphore.make(uploadsAtOnce);
  // Each upload's start, until its file id is in the state and recorded,
  // holds one permit; asking the server to remove the unsent uploads holds
  // them all, so no upload the server starts meanwhile is missing from
  // what the app keeps.
  const startsLock = yield* Semaphore.make(uploadsAtOnce);
  // Around every send's start and end, and every removal, so a file is
  // never removed while the message carrying it is being queued.
  const sendLock = yield* Semaphore.make(1);
  // One timer per account that starts the uploads waiting for the
  // connection, after a pause that grows (`sendRetryPause`); and one per
  // account after `TooManyUploads`.
  const retryTimers = yield* FiberMap.make<string>();
  const failedTries = new Map<string, number>();
  // The window's preview of each image whose upload waits for it.
  const previewAnswers = new Map<string, Deferred.Deferred<void>>();
  // Tokens the server answered 401 for: not used again by itself until
  // `Accounts` confirms them again, once; refused again after that, only
  // the person's Try again uses them (the rule is `tokenDoubts.ts`).
  const refusedTokens = new Set<string>();
  const tokenDoubts = yield* Ref.make<TokenDoubts>(noTokenDoubts);
  // Tokens whose account is signing out (`removeAllBeforeSignOut`): no
  // upload or sweep starts with one, since its record would go with the
  // account's file. By token, so a new sign-in of the account goes on.
  const signingOut = new Set<string>();
  // Whether a push of the progress is due on the timer (`publishSoon`).
  let progressPushDue = false;

  const view = Effect.map(Ref.get(state), attachmentsViewOf);

  const publish = Effect.gen(function* () {
    yield* listener.changed(yield* view);
  });

  /** Pushes the view within `progressPushInterval`, once for a burst of progress. */
  const publishSoon = Effect.gen(function* () {
    if (progressPushDue) {
      return;
    }
    progressPushDue = true;
    yield* Effect.forkIn(
      Effect.sleep(progressPushInterval).pipe(
        Effect.andThen(
          Effect.sync(() => {
            progressPushDue = false;
          }),
        ),
        Effect.andThen(publish),
      ),
      scope,
    );
  });

  const update = (
    change: (current: AttachmentsState<PreparedSend>) => AttachmentsState<PreparedSend>,
  ) => Effect.andThen(Ref.update(state, change), publish);

  /** The session to upload with for `accountId`: `signed-in`, and not refused unless the person asked. */
  const sessionFor = (accountId: string, byPerson: boolean) =>
    Effect.gen(function* () {
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session === undefined || (!byPerson && refusedTokens.has(session.token))) {
        return undefined;
      }
      return session;
    });

  /** Whether `place`'s channel is the one on screen, where the window may act. */
  const isOnScreen = (place: DraftPlace) =>
    Effect.map(
      channels.onScreen,
      (onScreen) => onScreen !== undefined && isSameChannel(onScreen, place),
    );

  /** Starts the upload of attachment `id` of the draft `key`, unless one runs for it already. */
  const startUpload = (key: string, id: string, byPerson: boolean): Effect.Effect<void> =>
    FiberMap.run(jobs, id, runUpload(key, id, byPerson), { onlyIfMissing: true }).pipe(
      Effect.asVoid,
    );

  /** Starts every upload of `accountId` waiting for one of `reasons`. */
  const startWaiting = (
    accountId: string,
    reasons: ReadonlyArray<WaitReason>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const [key, draft] of (yield* Ref.get(state)).drafts) {
        if (draft.place.accountId !== accountId) {
          continue;
        }
        for (const attachment of draft.attachments) {
          if (
            attachment.status === "waiting" &&
            attachment.waitingFor !== null &&
            reasons.includes(attachment.waitingFor)
          ) {
            yield* startUpload(key, attachment.id, false);
          }
        }
      }
    });

  /**
   * The server answered a call of `accountId`: it is reachable, so it is
   * no longer offline for uploads, and the ones that waited for the
   * connection go now.
   */
  const serverAnswered = (accountId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const wasOffline = yield* Ref.modify(state, (current) => {
        if (!current.offline.has(accountId)) {
          return [false, current] as const;
        }
        const offline = new Set(current.offline);
        offline.delete(accountId);
        return [true, { ...current, offline }] as const;
      });
      if (serverSweepWaiting.delete(accountId)) {
        yield* sweep(accountId);
      }
      if (!wasOffline) {
        return;
      }
      failedTries.delete(accountId);
      yield* FiberMap.remove(retryTimers, accountId);
      yield* publish;
      yield* startWaiting(accountId, ["offline"]);
      yield* sweepIfDue(accountId);
    });

  /**
   * An upload of `accountId` could not reach the server: the account is
   * offline for uploads, and one timer starts the waiting ones again after
   * a pause that grows with each failed try in a row. A timer already set
   * is left as it is.
   */
  const scheduleRetry = (accountId: string) =>
    Effect.gen(function* () {
      yield* update((current) =>
        current.offline.has(accountId)
          ? current
          : { ...current, offline: new Set(current.offline).add(accountId) },
      );
      if (yield* FiberMap.has(retryTimers, accountId)) {
        return;
      }
      const failures = (failedTries.get(accountId) ?? 0) + 1;
      failedTries.set(accountId, failures);
      yield* FiberMap.run(
        retryTimers,
        accountId,
        Effect.sleep(sendRetryPause(failures)).pipe(
          Effect.andThen(Effect.forkIn(startWaiting(accountId, ["offline"]), scope)),
        ),
        { onlyIfMissing: true },
      );
    });

  /** After `TooManyUploads`: the waiting ones start again after a pause. */
  const scheduleAfterTooMany = (accountId: string) =>
    FiberMap.run(
      retryTimers,
      `too-many ${accountId}`,
      Effect.sleep(tooManyUploadsPause).pipe(
        Effect.andThen(Effect.forkIn(startWaiting(accountId, ["too-many"]), scope)),
      ),
      { onlyIfMissing: true },
    ).pipe(Effect.asVoid);

  /**
   * Takes away the drafts `drop` picks, their uploads stopped first (one
   * starting records its id), then removed from the server where the
   * account can still ask: each holds one of the person's open uploads
   * until then. Where it cannot (the account signed out, the channel or
   * workspace gone), the server's sweep removes them a day after they
   * started.
   */
  const dropDrafts = (drop: (place: DraftPlace) => boolean) =>
    Effect.gen(function* () {
      const picked = withoutDrafts(yield* Ref.get(state), drop).dropped;
      if (picked.length === 0) {
        return;
      }
      for (const { draft } of picked) {
        for (const attachment of draft.attachments) {
          previewAnswers.delete(attachment.id);
          yield* FiberMap.remove(jobs, attachment.id);
        }
      }
      const dropped = yield* Ref.modify(state, (current) => {
        const result = withoutDrafts(current, drop);
        return [result.dropped, result.state] as const;
      });
      for (const { draft } of dropped) {
        for (const attachment of draft.attachments) {
          if (attachment.fileId !== null) {
            yield* removeFromServer(draft.place, attachment.fileId);
          }
        }
      }
      yield* publish;
    });

  /**
   * Removes from the server every upload not sent, in the background, for
   * a clean quit: each holds one of the person's open uploads, and a quit
   * forgets them here. Never waits for the server, so it cannot hold up
   * the quit; a request that does not get out in time leaves its upload to
   * the server's sweep.
   */
  const removeUnsentUploads = Effect.gen(function* () {
    for (const draft of (yield* Ref.get(state)).drafts.values()) {
      for (const attachment of draft.attachments) {
        if (attachment.fileId !== null) {
          yield* removeFromServer(draft.place, attachment.fileId);
        }
      }
    }
  });

  /**
   * The server answered 401 for `session`'s token: not used again by
   * itself until `Accounts` confirms it (`tokenDoubts.ts`), which it asks
   * unless the token is doubted already.
   */
  const tokenRefused = (session: SignedInSession) =>
    Effect.gen(function* () {
      const doubted = yield* Ref.modify(tokenDoubts, (doubts) => {
        const refusal = refusedOnSend(doubts, session.token);
        return [refusal.doubted, refusal.doubts] as const;
      });
      refusedTokens.add(session.token);
      if (!doubted) {
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      }
    });

  /**
   * Asks the server to remove `uploads` of `session`'s account, a few at a
   * time, and forgets the record of each it removed or no longer holds
   * (`removalOutcome`). Returns whether one waits for the connection or a
   * sign-in, kept to be removed later.
   */
  const removeOnServer = (session: SignedInSession, uploads: ReadonlyArray<OpenUpload>) =>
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
        yield* tokenRefused(session);
      }
      return outcomes.some((outcome) => outcome !== "done");
    });

  /** Removes the upload `fileId` from the server, if the account can still ask, and waits for it. */
  const removeFromServerNow = (place: DraftPlace, fileId: string) =>
    Effect.gen(function* () {
      const session = yield* sessionFor(place.accountId, true);
      if (session === undefined) {
        return;
      }
      const left = yield* removeOnServer(session, [
        { workspaceId: place.workspaceId, channelId: place.channelId, fileId },
      ]);
      if (left) {
        // Kept in the record; the next sweep of the account tries again.
        swept.delete(place.accountId);
      }
    });

  /** Removes the upload `fileId` from the server, in the background, if the account can still ask. */
  const removeFromServer = (place: DraftPlace, fileId: string) =>
    Effect.forkIn(removeFromServerNow(place, fileId), scope).pipe(Effect.asVoid);

  /**
   * Asks the server to remove every unsent upload this installation started
   * for `session`'s person (`Installation`), in every workspace, but those the account's drafts and queued messages
   * still need (`neededUploads`), once after start-up, the account's
   * sign-in or its confirmation: it frees what the record of open uploads
   * cannot know (a crash before an upload was recorded, a start whose
   * answer was lost, a cache file reduced or set aside). Asks again while
   * the answer says some remain, at most `unsentRemovalMaxCalls` times. It
   * forgets no record: the answer only counts, and the server removes only
   * this installation's uploads (an id that could not be kept is new each
   * run, so an older record is not among them). The record's sweep right
   * after asks about each upload by its id, a 404 counting as done. The
   * caller has read the queue (never while it is unread). Holds every
   * permit of `startsLock`, so no start is out while it asks. Not with
   * more to keep than `maxKeptUploads`: the server would remove some of
   * them, so the record's own removals and the server's sweep do it.
   * Waits for the connection (the server's next answer to the account
   * asks again) or `Accounts` (its confirmation does); any other answer (an older server
   * without the route, a refusal) ends it for this run.
   */
  const removeUnsentOnServer = (session: SignedInSession) =>
    Effect.gen(function* () {
      const { accountId } = session;
      const needed = yield* Effect.gen(function* () {
        return neededUploads(
          yield* Ref.get(state),
          accountId,
          yield* cache.unsentMessages(accountId),
        );
      }).pipe(Semaphore.withPermit(sendLock));
      if (needed.size > maxKeptUploads) {
        serverSwept.add(accountId);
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
            yield* tokenRefused(session);
            return;
          }
          if (failure instanceof ServerUnreachable && failure.reason !== "unexpected-answer") {
            serverSweepWaiting.add(accountId);
            return;
          }
          yield* Effect.logWarning(
            `Removing the unsent uploads on the server failed: ${describeFailure(failure)}`,
          );
          serverSwept.add(accountId);
          return;
        }
        if (answer.success.remaining === 0) {
          break;
        }
      }
      serverSwept.add(accountId);
    }).pipe(Semaphore.withPermits(startsLock, uploadsAtOnce));

  /**
   * Removes on the server, in the background, every recorded upload of
   * `accountId` that nothing will send (`uploadsToRemove`), at most
   * `sweepMaxRemovals` at a time, with its `signed-in` token not refused.
   * Not while the account's queue may hold messages this run has not read
   * (`Cache.queueUnread`): their files would look unneeded. Goes on with
   * the rest only while a run forgets some record, so records the disk
   * will not let go (busy, full) are not asked about again and again.
   */
  const sweep = (accountId: string): Effect.Effect<void> =>
    coalesced(
      `sweep ${accountId}`,
      Effect.gen(function* () {
        const session = yield* sessionFor(accountId, false);
        if (session === undefined || signingOut.has(session.token)) {
          return;
        }
        // Read first: the first read of the file this run reads its queue,
        // which `queueUnread` then counts.
        yield* cache.unsentMessages(accountId);
        if (yield* cache.queueUnread(accountId)) {
          return;
        }
        if (!serverSwept.has(accountId)) {
          yield* removeUnsentOnServer(session);
        }
        const records = yield* cache.openUploads(accountId);
        // Read after the records, under the send's lock: an upload
        // recorded or queued meanwhile is among what they hold.
        const leftovers = yield* Effect.gen(function* () {
          return uploadsToRemove(
            records,
            yield* Ref.get(state),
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

  /** Sweeps `accountId` unless it was swept to the end since start-up, its sign-in or its confirmation. */
  const sweepIfDue = (accountId: string) =>
    swept.has(accountId) && serverSwept.has(accountId) ? Effect.void : sweep(accountId);

  /**
   * Before the person signs out an account (`Accounts.beforeSignOut`): its
   * uploads stop, none starts again, and every recorded one is removed on
   * the server while the token still works, since the account's file and
   * queue go with the sign-out. What does not get through in time is left
   * to the server's sweep.
   */
  const removeAllBeforeSignOut = (session: SignedInSession) =>
    Effect.gen(function* () {
      signingOut.add(session.token);
      for (const draft of (yield* Ref.get(state)).drafts.values()) {
        if (draft.place.accountId !== session.accountId) {
          continue;
        }
        for (const attachment of draft.attachments) {
          previewAnswers.delete(attachment.id);
          // One starting records its id first.
          yield* FiberMap.remove(jobs, attachment.id);
        }
      }
      yield* removeOnServer(session, yield* cache.openUploads(session.accountId));
    });

  /** The attachment `id` of the draft `key` now, or `AttachmentGone`. */
  const current = (key: string, id: string) =>
    Effect.flatMap(Ref.get(state), (now) => {
      const found = attachmentIn(now, key, id);
      return found === undefined ? Effect.fail(new AttachmentGone()) : Effect.succeed(found);
    });

  const changeAttachment = (
    key: string,
    id: string,
    change: (attachment: Attachment) => Attachment,
  ) => Ref.update(state, (now) => withAttachment(now, key, id, change));

  /** Stores the window's preview while the server takes one: after piece 1, before complete. Never fails. */
  const sendPreviewIfDue = (key: string, id: string, place: DraftPlace, session: SignedInSession) =>
    Effect.gen(function* () {
      const attachment = yield* current(key, id);
      if (
        attachment.preview === null ||
        attachment.previewStored ||
        attachment.fileId === null ||
        attachment.piecesStored < 1 ||
        attachment.serverKind === null
      ) {
        return;
      }
      const stored = yield* server
        .putFilePreview(
          session.token,
          place.workspaceId,
          place.channelId,
          attachment.fileId,
          attachment.preview,
        )
        .pipe(Effect.result);
      // A preview is a nicety: one the server did not take is dropped, and
      // the upload goes on (a 401 or a channel gone shows in its next call).
      yield* changeAttachment(key, id, (now) => ({
        ...now,
        preview: null,
        previewStored: Result.isSuccess(stored),
      }));
    }).pipe(Effect.catch(() => Effect.void));

  /**
   * One try of the upload of `id`, from the first piece the server does
   * not hold (starting the upload when the server holds none), then the
   * preview and the completion.
   */
  const attemptOnce = (key: string, id: string, place: DraftPlace, session: SignedInSession) =>
    Effect.gen(function* () {
      const { token } = session;
      const { workspaceId, channelId } = place;
      let attachment = yield* current(key, id);
      const source = attachment.source;
      if (source === null) {
        return;
      }
      if (attachment.fileId === null) {
        const { name, size, width, height } = attachment;
        // Started and recorded in one step: a removal waits for it, so it
        // always knows the upload to remove.
        yield* Semaphore.withPermit(startsLock)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const started = yield* server.startFileUpload(
                token,
                workspaceId,
                channelId,
                installation.id,
                {
                  name,
                  size,
                  ...(width !== null && height !== null ? { width, height } : {}),
                },
              );
              if (!isUsableStart(size, started)) {
                yield* removeFromServer(place, started.fileId);
                return yield* new UnusableStart();
              }
              // The pieces are cut as the server says (`pieceSize`).
              yield* changeAttachment(key, id, (now) => ({
                ...now,
                fileId: started.fileId,
                piecesStored: 0,
                pieceSize: started.pieceSize,
                serverKind: null,
                previewStored: false,
              }));
              // Recorded on the disk too, so a later start can remove it if
              // nothing sends it (`sweep`).
              return yield* cache.recordOpenUpload(place.accountId, {
                workspaceId,
                channelId,
                fileId: started.fileId,
              });
            }),
          ),
        );
        attachment = yield* current(key, id);
      }
      const fileId = attachment.fileId;
      if (fileId === null) {
        return;
      }
      for (
        let piece = attachment.piecesStored + 1;
        piece <= piecesOf(attachment.size, attachment.pieceSize);
        piece += 1
      ) {
        const bytes = yield* readPiece(source, attachment.size, piece, attachment.pieceSize);
        const stored = yield* server.putFilePiece(
          token,
          workspaceId,
          channelId,
          fileId,
          piece,
          bytes,
        );
        yield* changeAttachment(key, id, (now) => ({
          ...now,
          piecesStored: piece,
          serverKind: piece === 1 ? stored.kind : now.serverKind,
        }));
        yield* publishSoon;
        if (piece === 1) {
          yield* sendPreviewIfDue(key, id, place, session);
        }
      }
      yield* sendPreviewIfDue(key, id, place, session);
      const completed = yield* server.completeFileUpload(token, workspaceId, channelId, fileId);
      yield* update((now) =>
        withAttachment(now, key, id, (held) => ({
          ...held,
          status: "ready",
          waitingFor: null,
          problem: null,
          file: completed.file,
          preview: null,
          wantsPreview: false,
        })),
      );
    });

  /**
   * The upload of `id`, with one start from nothing when the server no
   * longer holds what it had (`start-over`): an upload removed or swept.
   * A completion whose answer was lost needs none: the server answers a
   * completion again with the file while it is not sent.
   */
  const attempt = (key: string, id: string, place: DraftPlace, session: SignedInSession) =>
    Effect.gen(function* () {
      const first = yield* attemptOnce(key, id, place, session).pipe(Effect.result);
      if (Result.isSuccess(first)) {
        return first.success;
      }
      const failure = first.failure;
      const startsOver =
        !(failure instanceof AttachmentGone) &&
        !(failure instanceof SourceUnreadable) &&
        !(failure instanceof UnusableStart) &&
        classifyUploadFailure(failure).kind === "start-over";
      if (!startsOver) {
        return yield* failure;
      }
      const before = yield* current(key, id);
      if (before.fileId !== null) {
        // Waited for: the old upload still counts among the person's open
        // ones, so near the server's limit the new start would be refused.
        yield* removeFromServerNow(place, before.fileId);
      }
      yield* changeAttachment(key, id, startedOver);
      return yield* attemptOnce(key, id, place, session);
    });

  /** What a failed upload of `id` does next (`classifyUploadFailure`). */
  const uploadFailed = (
    key: string,
    id: string,
    place: DraftPlace,
    session: SignedInSession,
    failure: UploadFailure,
  ) =>
    Effect.gen(function* () {
      if (failure instanceof UnusableStart) {
        yield* Effect.logWarning("The server started an upload in pieces this app cannot send.");
        yield* update((now) =>
          withAttachment(now, key, id, (held) => failedWith(held, "upload-failed")),
        );
        return;
      }
      if (failure instanceof SourceUnreadable) {
        yield* Effect.logWarning("A file changed or could not be read while it uploaded.");
        yield* update((now) =>
          withAttachment(now, key, id, (held) => ({
            ...failedWith(held, "upload-failed"),
            sourceStale: true,
          })),
        );
        return;
      }
      yield* Effect.logWarning(`Uploading a file failed: ${describeFailure(failure)}`);
      const outcome = classifyUploadFailure(failure);
      switch (outcome.kind) {
        case "wait":
          yield* update((now) =>
            withAttachment(now, key, id, (held) => waitingFor(held, outcome.reason)),
          );
          if (outcome.reason === "offline") {
            yield* scheduleRetry(place.accountId);
          } else if (outcome.reason === "too-many") {
            yield* serverAnswered(place.accountId);
            yield* scheduleAfterTooMany(place.accountId);
          } else {
            // `Accounts` decides what the 401 means; the upload waits for it.
            yield* tokenRefused(session);
          }
          return;
        case "gone":
          // In the background: dropping the drafts stops this very upload.
          yield* Effect.forkIn(
            Effect.gen(function* () {
              yield* dropDrafts(
                (other) =>
                  other.accountId === place.accountId &&
                  other.workspaceId === place.workspaceId &&
                  (outcome.what === "workspace" || other.channelId === place.channelId),
              );
              yield* outcome.what === "channel"
                ? channels.channelGone(session, place.workspaceId, place.channelId)
                : channels.workspaceGone(session, place.workspaceId);
            }),
            scope,
          );
          return;
        case "start-over":
        case "failed":
          yield* serverAnswered(place.accountId);
          yield* update((now) =>
            withAttachment(now, key, id, (held) =>
              failedWith(held, outcome.kind === "failed" ? outcome.problem : "upload-failed"),
            ),
          );
      }
    });

  /** The upload's steps, in one of the slots. */
  const uploadSteps = (key: string, id: string, byPerson: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Ref.get(state);
      const draft = now.drafts.get(key);
      const attachment = attachmentIn(now, key, id);
      if (
        draft === undefined ||
        attachment === undefined ||
        attachment.source === null ||
        (attachment.status !== "waiting" && attachment.status !== "uploading")
      ) {
        return;
      }
      const { place } = draft;
      const session = yield* sessionFor(place.accountId, byPerson);
      if (session === undefined || signingOut.has(session.token)) {
        // Not `signed-in` now: it goes once `Accounts` confirms the account.
        yield* update((held) => withAttachment(held, key, id, (one) => waitingFor(one, "sign-in")));
        return;
      }
      yield* update((held) =>
        withAttachment(held, key, id, (one) => ({
          ...one,
          status: "uploading",
          waitingFor: null,
          problem: null,
        })),
      );
      const result = yield* attempt(key, id, place, session).pipe(Effect.result);
      if (Result.isSuccess(result)) {
        refusedTokens.delete(session.token);
        yield* Ref.update(tokenDoubts, (doubts) => tokenWorked(doubts, session.token));
        yield* serverAnswered(place.accountId);
        return;
      }
      if (result.failure instanceof AttachmentGone) {
        return;
      }
      yield* uploadFailed(key, id, place, session, result.failure);
    });

  /**
   * The upload of attachment `id`: for an image, the window's preview first
   * (at most `previewWaitMillis`), then the steps in a slot, then whatever
   * send waits for it.
   */
  const runUpload = (key: string, id: string, byPerson: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const answer = previewAnswers.get(id);
      if (answer !== undefined) {
        yield* Deferred.await(answer).pipe(Effect.timeoutOption(previewWaitMillis));
        previewAnswers.delete(id);
        const waited = attachmentIn(yield* Ref.get(state), key, id);
        if (waited?.wantsPreview === true) {
          // The window did not answer in time: the upload goes without.
          yield* update((now) =>
            withAttachment(now, key, id, (held) => ({ ...held, wantsPreview: false })),
          );
        }
      }
      yield* uploadSteps(key, id, byPerson).pipe(Semaphore.withPermit(slots));
      yield* settleSend(key);
    });

  /** A notice for a send that found the queue at a cap once its files were ready. */
  const queueFullNotice =
    "Too many messages are waiting to be sent here, so this one was not. Send it again once some have gone.";

  /**
   * Ends the send waiting in the draft `key` when its files allow: queued
   * once every one is ready, or ended unsent when one failed or is gone.
   */
  const settleSend = (key: string) =>
    Effect.gen(function* () {
      const draft = (yield* Ref.get(state)).drafts.get(key);
      if (draft === undefined || draft.sending === null) {
        return;
      }
      const readiness = sendReadiness(draft);
      if (readiness.kind === "none" || readiness.kind === "waiting") {
        return;
      }
      if (readiness.kind === "ended") {
        yield* update((now) => {
          const held = now.drafts.get(key);
          return held === undefined ? now : withDraft(now, key, withSendEnded(held, false));
        });
        return;
      }
      const { sending } = draft;
      const outcome = yield* messages.queuePrepared(
        sending.prepared,
        sending.clientMessageId,
        sending.text,
        readiness.files,
      );
      yield* update((now) => {
        const held = now.drafts.get(key);
        if (held === undefined || held.sending?.clientMessageId !== sending.clientMessageId) {
          return now;
        }
        const ended = withSendEnded(held, outcome === "queued");
        return withDraft(
          now,
          key,
          outcome === "queued" ? ended : { ...ended, notice: queueFullNotice },
        );
      });
    }).pipe(Semaphore.withPermit(sendLock));

  /** Adds `checked` files to the draft of `place`, and starts their uploads. */
  const addChecked = (place: DraftPlace, checked: ReadonlyArray<CheckedPath>) =>
    Effect.gen(function* () {
      const added: Array<NewAttachment> = [];
      const leftOut = {
        folders: 0,
        empty: 0,
        unreadable: 0,
        pastCap: 0,
      } satisfies LeftOut;
      for (const file of checked) {
        switch (file.kind) {
          case "file":
            added.push({
              id: crypto.randomUUID(),
              name: file.name,
              size: file.size,
              kind: file.fileKind,
              source: file.source,
            });
            break;
          case "folder":
            leftOut.folders += 1;
            break;
          case "empty":
            leftOut.empty += 1;
            break;
          case "unreadable":
            leftOut.unreadable += 1;
            break;
          case "past-cap":
            leftOut.pastCap += 1;
        }
      }
      const key = draftKeyOf(place);
      const toUpload = yield* Ref.modify(state, (now) => {
        const result = withAdded(now, place, added, leftOut);
        return [result.toUpload, result.state] as const;
      });
      for (const id of toUpload) {
        if (attachmentIn(yield* Ref.get(state), key, id)?.wantsPreview === true) {
          previewAnswers.set(id, yield* Deferred.make<void>());
        }
      }
      yield* publish;
      for (const id of toUpload) {
        yield* startUpload(key, id, false);
      }
    });

  /** Adds the files the window handed over to the draft of `place`, in order. */
  const addFiles = (place: DraftPlace, files: ReadonlyArray<HandedFile>) =>
    Effect.gen(function* () {
      if (!(yield* isOnScreen(place))) {
        yield* Effect.logWarning(
          "The window added files to a box whose channel is not on screen; nothing was done.",
        );
        return;
      }
      const checked: Array<CheckedPath> = [];
      for (const file of files) {
        checked.push(
          file.kind === "path"
            ? yield* checkPath(file.path)
            : file.kind === "past-cap"
              ? { kind: "past-cap" }
              : checkPasted(file.name, file.size, file.bytes),
        );
      }
      yield* addChecked(place, checked);
    });

  /**
   * Follows the accounts: the drafts of an account no longer listed, or
   * signed out, go; a token refused with a 401 that `Accounts` confirmed
   * again goes on by itself, once; uploads waiting for a sign-in go.
   */
  const accountsChanged = Effect.gen(function* () {
    const { accounts: listed } = yield* accounts.view;
    const shown = new Set(
      listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
    );
    yield* dropDrafts((place) => !shown.has(place.accountId));
    const sessions = yield* accounts.signedInSessions;
    const signedIn = new Set(sessions.map((session) => session.token));
    const confirmed = yield* Ref.modify(tokenDoubts, (doubts) => {
      const followed = followRefusals(doubts, refusedTokens, signedIn);
      return [followed.confirmed, followed.doubts] as const;
    });
    for (const token of confirmed) {
      refusedTokens.delete(token);
    }
    // An account not `signed-in` now is swept again once it is (a sign-in,
    // or `Accounts` confirming it).
    const signedInAccounts = new Set(sessions.map((session) => session.accountId));
    for (const accountId of swept) {
      if (!signedInAccounts.has(accountId)) {
        swept.delete(accountId);
      }
    }
    for (const accountId of serverSwept) {
      if (!signedInAccounts.has(accountId)) {
        serverSwept.delete(accountId);
      }
    }
    for (const session of sessions) {
      if (!refusedTokens.has(session.token)) {
        yield* startWaiting(session.accountId, ["sign-in"]);
        yield* sweepIfDue(session.accountId);
      }
    }
  });

  /**
   * Follows the lists: the drafts of a channel the list on screen no longer
   * holds (and that is not the channel viewed), or of a workspace an
   * account's loaded list no longer holds, go.
   */
  const listsChanged = Effect.gen(function* () {
    const list = yield* channels.listOnScreen;
    const onScreen = yield* channels.onScreen;
    const workspaceLists = (yield* workspaces.view).accounts;
    yield* dropDrafts((place) => {
      const channelGone =
        list !== undefined &&
        list.accountId === place.accountId &&
        list.workspaceId === place.workspaceId &&
        !list.channelIds.includes(place.channelId) &&
        !(onScreen !== undefined && isSameChannel(onScreen, place));
      const ofAccount = workspaceLists.find((account) => account.accountId === place.accountId);
      const workspaceGone =
        ofAccount !== undefined &&
        ofAccount.status === "loaded" &&
        !ofAccount.workspaces.some((workspace) => workspace.id === place.workspaceId);
      return channelGone || workspaceGone;
    });
  });

  yield* accounts.follow(Effect.forkIn(accountsChanged, scope).pipe(Effect.asVoid));
  yield* workspaces.follow(Effect.forkIn(listsChanged, scope).pipe(Effect.asVoid));
  yield* channels.follow(Effect.forkIn(listsChanged, scope).pipe(Effect.asVoid));
  yield* messages.followReachable(serverAnswered);
  yield* accounts.beforeSignOut(removeAllBeforeSignOut);
  // A queued message with files deleted, or refused for its files: what it
  // carried is no longer needed. Swept for every account, in the background.
  yield* cache.followUnsent(
    Effect.gen(function* () {
      for (const session of yield* accounts.signedInSessions) {
        yield* sweep(session.accountId);
      }
    }),
  );

  const send = (
    place: DraftPlace,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    alsoInChannel: boolean,
  ): Effect.Effect<AttachmentsSendResult> =>
    Effect.gen(function* () {
      const key = draftKeyOf(place);
      const draft = draftOf(yield* Ref.get(state), place);
      if (draft.sending !== null) {
        return sendResult("busy", null);
      }
      const chosen = sendableIds(draft, attachmentIds);
      if (chosen.length === 0 && text.trim().length === 0) {
        return sendResult("nothing-to-send", null);
      }
      if (!canSendChosen(draft, chosen)) {
        return sendResult("has-problems", null);
      }
      const prepared = yield* messages.prepareSend(
        place,
        place.parentMessageId === null
          ? null
          : { parentMessageId: place.parentMessageId, alsoInChannel },
      );
      if (typeof prepared === "string") {
        return sendResult(prepared, null);
      }
      // The main process makes the id, never the window.
      const clientMessageId = crypto.randomUUID();
      const sending = { clientMessageId, text, attachmentIds: chosen, prepared };
      const readiness = sendReadiness<PreparedSend>({ ...draft, sending });
      if (readiness.kind === "ready") {
        const outcome = yield* messages.queuePrepared(
          prepared,
          clientMessageId,
          text,
          readiness.files,
        );
        if (outcome === "queued") {
          yield* update((now) => withDraft(now, key, withQueuedNow(draftOf(now, place), chosen)));
        }
        return sendResult(outcome, outcome === "queued" ? clientMessageId : null);
      }
      // Some still upload: the message waits for them (`settleSend`).
      yield* update((now) =>
        withDraft(now, key, { ...draftOf(now, place), sending, sendEnded: null }),
      );
      return sendResult("waiting-for-files", clientMessageId);
    }).pipe(Semaphore.withPermit(sendLock));

  const remove = (place: DraftPlace, id: string) =>
    Effect.gen(function* () {
      const key = draftKeyOf(place);
      if (attachmentIn(yield* Ref.get(state), key, id) === undefined) {
        // Usually sent, or removed, just before the click arrived.
        yield* Effect.logInfo(
          "The window removed an attachment that is not there; nothing was done.",
        );
        return;
      }
      // Stops its upload; one that is starting finishes recording its id first.
      yield* FiberMap.remove(jobs, id);
      previewAnswers.delete(id);
      const held = attachmentIn(yield* Ref.get(state), key, id);
      yield* update((now) => withoutAttachment(now, key, id));
      if (held?.fileId !== null && held?.fileId !== undefined) {
        yield* removeFromServer(place, held.fileId);
      }
    }).pipe(Semaphore.withPermit(sendLock));

  const retry = (place: DraftPlace, id: string) =>
    Effect.gen(function* () {
      const key = draftKeyOf(place);
      const held = attachmentIn(yield* Ref.get(state), key, id);
      if (held === undefined || (held.status !== "failed" && held.status !== "waiting")) {
        return;
      }
      if (held.sourceStale && held.source?.kind === "path") {
        // The file changed: read it again, and upload what it holds now.
        const checked = yield* checkPath(held.source.path);
        if (held.fileId !== null) {
          yield* removeFromServer(place, held.fileId);
        }
        yield* update((now) =>
          withAttachment(now, key, id, (one) =>
            withReread(one, checked.kind === "file" ? checked : null),
          ),
        );
        if (checked.kind !== "file" || checked.source === null) {
          return;
        }
      } else {
        yield* update((now) => withAttachment(now, key, id, (one) => waitingFor(one, "turn")));
      }
      yield* startUpload(key, id, true);
    });

  const setPreview = (
    place: DraftPlace,
    id: string,
    preview: Uint8Array | null,
    width: number | null,
    height: number | null,
  ) =>
    Effect.gen(function* () {
      const usable =
        preview !== null &&
        preview.length > 0 &&
        preview.length <= filePreviewMaxSize &&
        isPreviewKind(detectFileKind(preview));
      if (preview !== null && !usable) {
        yield* Effect.logWarning(
          "The window made a preview the server would not take; it was left out.",
        );
      }
      const sized = width !== null && height !== null;
      yield* update((now) =>
        withAttachment(now, draftKeyOf(place), id, (held) =>
          held.previewStored || held.status === "ready"
            ? { ...held, wantsPreview: false }
            : {
                ...held,
                wantsPreview: false,
                preview: usable ? preview : null,
                // The size goes with the start, so only before it.
                ...(held.fileId === null && sized ? { width, height } : {}),
              },
        ),
      );
      const answer = previewAnswers.get(id);
      if (answer !== undefined) {
        yield* Deferred.succeed(answer, undefined);
      }
    });

  const readImage = (place: DraftPlace, id: string) =>
    Effect.gen(function* () {
      const held = attachmentIn(yield* Ref.get(state), draftKeyOf(place), id);
      if (held === undefined || held.kind === null || held.source === null) {
        return null;
      }
      return (yield* readWhole(held.source, previewSourceMaxSize)) ?? null;
    });

  return Attachments.of({
    view,
    chooseFiles: (place) =>
      Effect.gen(function* () {
        if (!(yield* isOnScreen(place))) {
          yield* Effect.logWarning(
            "The window asked to choose files for a box whose channel is not on screen; nothing was done.",
          );
          return;
        }
        const paths = yield* chooser.choose;
        yield* addFiles(
          place,
          paths.map((path) => ({ kind: "path", path })),
        );
      }),
    addFiles,
    setPreview,
    remove,
    retry,
    clearSendEnded: (place, clientMessageId) =>
      update((now) => {
        const key = draftKeyOf(place);
        const held = now.drafts.get(key);
        return held === undefined
          ? now
          : withDraft(now, key, withSendEndedTaken(held, clientMessageId));
      }),
    dismissNotice: (place) =>
      update((now) => {
        const key = draftKeyOf(place);
        const held = now.drafts.get(key);
        return held === undefined ? now : withDraft(now, key, { ...held, notice: null });
      }),
    send,
    readImage,
    removeUnsentUploads,
  });
});

export class Attachments extends Context.Service<
  Attachments,
  {
    /** Every draft's attachments, as the window gets them. */
    readonly view: Effect.Effect<AttachmentsView>;
    /** Opens the system's file chooser and adds what the person chose to the draft of `place`. */
    chooseFiles(place: DraftPlace): Effect.Effect<void>;
    /** Adds files dropped or pasted on the box of `place`, in order (`HandedFile`). */
    addFiles(place: DraftPlace, files: ReadonlyArray<HandedFile>): Effect.Effect<void>;
    /**
     * The window's preview of the image attachment `id`, with the image's
     * width and height, or none (`null`): its upload waits for this, at most
     * `previewWaitMillis`.
     */
    setPreview(
      place: DraftPlace,
      id: string,
      preview: Uint8Array | null,
      width: number | null,
      height: number | null,
    ): Effect.Effect<void>;
    /** Removes an attachment: its upload stops, and the server's copy is removed. */
    remove(place: DraftPlace, id: string): Effect.Effect<void>;
    /** Try again on a failed attachment, or now on one waiting. */
    retry(place: DraftPlace, id: string): Effect.Effect<void>;
    /** Clears what the draft's last add left out. */
    dismissNotice(place: DraftPlace): Effect.Effect<void>;
    /** The window took how the draft's waited send `clientMessageId` ended (`sendEnded`): it goes. */
    clearSendEnded(place: DraftPlace, clientMessageId: string): Effect.Effect<void>;
    /**
     * Sends `text` with the attachments of `attachmentIds` still in the
     * draft: queued at once when every one is ready, else once they are.
     */
    send(
      place: DraftPlace,
      text: string,
      attachmentIds: ReadonlyArray<string>,
      alsoInChannel: boolean,
    ): Effect.Effect<AttachmentsSendResult>;
    /**
     * The bytes of the image attachment `id`, for the window to make its
     * preview from, at most `previewSourceMaxSize`; `null` otherwise.
     */
    readImage(place: DraftPlace, id: string): Effect.Effect<Uint8Array | null>;
    /**
     * For a clean quit: starts removing every upload not sent from the
     * server, in the background, and returns at once.
     */
    readonly removeUnsentUploads: Effect.Effect<void>;
  }
>()("@zeke/desktop/Attachments") {
  static readonly layer = Layer.effect(Attachments, makeAttachments);
}
