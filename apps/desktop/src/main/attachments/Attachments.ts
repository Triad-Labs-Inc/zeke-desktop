import { imageHeaderBytes, imageSizeOf } from "@zeke/shared/imageSizes";
import {
  canDecodeForPreview,
  isMediaKind,
  mediaFamilyOf,
  mediaSourceMaxSize,
  previewSourceMaxSize,
} from "@zeke/shared/messageFileRules";
import {
  type AttachmentsSendOutcome,
  type AttachmentsView,
  detectFileKind,
  type DraftPlace,
  filePreviewMaxSize,
  isPreviewKind,
  maxFilesPerMessage,
  piecesOf,
} from "@zeke/shared";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  FiberMap,
  Layer,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { isSameChannel } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { Messages, type PreparedSend } from "../messages/Messages.ts";
import { sendRetryPause } from "../messages/sendQueue.ts";
import { type FileCallFailure, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { Installation } from "./installation.ts";
import {
  type Attachment,
  attachmentIn,
  attachmentsViewOf,
  type AttachmentsState,
  canSendChosen,
  withBlocked,
  draftKeyOf,
  draftOf,
  failedWith,
  isUploadAging,
  isUsableStart,
  type LeftOut,
  lostStartRemovalGapMillis,
  mayHaveLostStart,
  type NewAttachment,
  noAttachments,
  previewWaitMillis,
  progressPushInterval,
  sendableIds,
  sendReadiness,
  startedOver,
  tooManyUploadsPause,
  uploadRefreshCheckMillis,
  uploadsAtOnce,
  type WaitReason,
  waitingFor,
  withAdded,
  withAttachment,
  withDraft,
  withNeedsAddingAgain,
  withoutAttachment,
  withoutDrafts,
  withQueuedNow,
  withReread,
  withSendEnded,
  withSendEndedTaken,
  withUploadAgain,
  serverTakesPreview,
} from "./attachmentLists.ts";
import { classifyUploadFailure } from "./uploadFailures.ts";
import {
  checkPasted,
  checkPath,
  type CheckedPath,
  isSourceUnchanged,
  readPiece,
  readWhole,
  SourceUnreadable,
} from "./attachmentSources.ts";
import { makeUnsentRemoval } from "./unsentRemoval.ts";
import { makeUploadSweep } from "./uploadSweep.ts";
import { makeUploadTokens } from "./uploadTokens.ts";

/**
 * The files attached in the message boxes: each draft's attachments, their
 * uploads, and sending them with a message (`attachmentLists.ts` holds the
 * rules and their reasons). The drafts are in memory: a quit forgets them.
 * Each upload not sent holds one of the person's open uploads on the
 * server, so every one it will not send is removed there: a file taken
 * out, a draft dropped while the account can still ask, and, at a clean
 * quit, the drafts' uploads (`removeUnsentUploads`, never waited for).
 *
 * Every upload started is recorded in the account's cache file until it
 * is sent, removed, or gone on the server, and a sweep removes what
 * nothing will send (`uploadSweep.ts`), after the installation-wide
 * removal (`unsentRemoval.ts`). So what a crash, a quit or a lost
 * connection left is removed at the next start. Signing out removes all of
 * the account's recorded uploads before its session ends
 * (`Accounts.beforeSignOut`), since its file goes with it. What none of
 * that reaches, the server's sweep removes a day after the upload started.
 *
 * Every request is made with the account's `signed-in` token, chosen by
 * `uploadTokens.ts`: the window never holds one, and names attachments
 * only by the ids made here.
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
 * when `size` is within `pastedFileMaxSize`), or one past the cap of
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
  // By attachment id: the aged upload a refresh replaces (`refreshAgedUploads`),
  // removed before the new one starts (`uploadSteps`). An attachment taken
  // out or dropped meanwhile takes its entry with it and removes that
  // upload too (`takeAged`).
  const agedUploads = new Map<string, string>();
  const tokens = yield* makeUploadTokens(accounts, scope);
  const unsentRemoval = makeUnsentRemoval({
    readState: Ref.get(state),
    cache,
    server,
    installation,
    tokens,
    sendLock,
    startsLock,
    startsPermits: uploadsAtOnce,
  });
  const removals = makeUploadSweep({
    readState: Ref.get(state),
    cache,
    server,
    tokens,
    unsentRemoval,
    sendLock,
    coalesced,
    scope,
  });
  // Forgets an attachment's aged upload and removes it, once its job is
  // stopped: nothing will replace it now.
  const takeAged = (place: DraftPlace, id: string) =>
    Effect.gen(function* () {
      const aged = agedUploads.get(id);
      agedUploads.delete(id);
      if (aged !== undefined) {
        yield* removals.removeSoon(place, aged);
      }
    });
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
      if (unsentRemoval.takeWaiting(accountId)) {
        yield* removals.sweep(accountId);
      }
      if (!wasOffline) {
        return;
      }
      failedTries.delete(accountId);
      yield* FiberMap.remove(retryTimers, accountId);
      yield* publish;
      yield* startWaiting(accountId, ["offline"]);
      yield* removals.sweepIfDue(accountId);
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

  // When each account last asked again for the removal after a lost start.
  const lostStartAsked = new Map<string, number>();

  /**
   * A start of `accountId` may have lost its answer: the server may hold
   * an upload the app never learned of, so the installation-wide removal is
   * asked again (`unsentRemoval.askAgain`), at the server's next answer to
   * the account, at most once per `lostStartRemovalGapMillis`: a loss
   * sooner after the last ask waits for the gap to end.
   */
  const startAnswerLost = (accountId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const last = lostStartAsked.get(accountId);
      const wait = last === undefined ? 0 : Math.max(0, last + lostStartRemovalGapMillis - now);
      yield* FiberMap.run(
        retryTimers,
        `lost-start ${accountId}`,
        Effect.sleep(wait).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((asked) => {
            lostStartAsked.set(accountId, asked);
            unsentRemoval.askAgain(accountId);
          }),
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
            yield* removals.removeSoon(draft.place, attachment.fileId);
          }
          yield* takeAged(draft.place, attachment.id);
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
          yield* removals.removeSoon(draft.place, attachment.fileId);
        }
      }
    }
  });

  /**
   * Before the person signs out an account (`Accounts.beforeSignOut`): its
   * uploads stop, none starts again, and every recorded one is removed on
   * the server while the token still works, since the account's file and
   * queue go with the sign-out. What does not get through in time is left
   * to the server's sweep.
   */
  const removeAllBeforeSignOut = (session: SignedInSession) =>
    Effect.gen(function* () {
      tokens.startSigningOut(session.token);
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
      yield* removals.removeOnServer(session, yield* cache.openUploads(session.accountId));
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
        !serverTakesPreview(attachment)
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
      // One it took is kept, for an upload started again (`withUploadAgain`).
      yield* changeAttachment(key, id, (now) =>
        Result.isSuccess(stored)
          ? { ...now, previewStored: true }
          : { ...now, preview: null, previewStored: false },
      );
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
        const { name, size, width, height, durationMillis, pages } = attachment;
        // Started and recorded in one step: a removal waits for it, so it
        // always knows the upload to remove.
        yield* Semaphore.withPermit(startsLock)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              // Taken before the call: the server's sweep counts from its start.
              const startedAt = yield* Clock.currentTimeMillis;
              const started = yield* server.startFileUpload(
                token,
                workspaceId,
                channelId,
                installation.id,
                {
                  name,
                  size,
                  ...(width !== null && height !== null ? { width, height } : {}),
                  ...(durationMillis === null ? {} : { durationMillis }),
                  ...(pages === null ? {} : { pages }),
                },
              );
              if (!isUsableStart(size, started)) {
                yield* removals.removeSoon(place, started.fileId);
                return yield* new UnusableStart();
              }
              // The pieces are cut as the server says (`pieceSize`).
              yield* changeAttachment(key, id, (now) => ({
                ...now,
                fileId: started.fileId,
                startedAt,
                piecesStored: 0,
                pieceSize: started.pieceSize,
                serverKind: null,
                serverMedia: null,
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
          serverMedia:
            piece === 1 ? (isMediaKind(stored.media) ? stored.media : null) : now.serverMedia,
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
        yield* removals.removeNow(place, before.fileId);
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
      if (
        mayHaveLostStart(failure) &&
        attachmentIn(yield* Ref.get(state), key, id)?.fileId === null
      ) {
        yield* startAnswerLost(place.accountId);
      }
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
            yield* tokens.refused(session);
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
        case "blocked":
          // The server removed the upload: nothing to remove, and nothing to try again.
          yield* serverAnswered(place.accountId);
          yield* update((now) => withAttachment(now, key, id, withBlocked));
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
      const session = yield* tokens.sessionFor(place.accountId, byPerson);
      if (session === undefined || tokens.isSigningOut(session.token)) {
        // Not `signed-in` now: it goes once `Accounts` confirms the account.
        yield* update((held) => withAttachment(held, key, id, (one) => waitingFor(one, "sign-in")));
        return;
      }
      const aged = agedUploads.get(id);
      if (aged !== undefined) {
        // Waited for, as a start over waits (`attempt`): the old upload's
        // size counts toward the workspace's storage pool, and the open
        // uploads, until the server marks it removing, so near either limit
        // the new start would be refused. A 404 counts as done
        // (`removalOutcome`). Not reached, or the token refused, the upload
        // waits as a failed start would, and its next try removes the old
        // one first: the record keeps it meanwhile, and the sweep may
        // remove it before then, which the next try then finds done.
        const removed = yield* removals.removeNow(place, aged);
        if (removed === "wait") {
          yield* update((held) =>
            withAttachment(held, key, id, (one) => waitingFor(one, "offline")),
          );
          yield* scheduleRetry(place.accountId);
          return;
        }
        if (removed === "sign-in") {
          // `removeNow` handed the 401 to `Accounts`; a confirmation starts it again.
          yield* update((held) =>
            withAttachment(held, key, id, (one) => waitingFor(one, "sign-in")),
          );
          return;
        }
        agedUploads.delete(id);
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
        yield* tokens.worked(session);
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
              media: file.mediaKind,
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
      // Only as many files are opened as the draft has room for: the rest
      // (up to `handedFilesMaxCount`) are counted as not added, unread.
      const room = Math.max(
        0,
        maxFilesPerMessage - draftOf(yield* Ref.get(state), place).attachments.length,
      );
      const checked: Array<CheckedPath> = [];
      let usable = 0;
      for (const file of files) {
        if (usable >= room || file.kind === "past-cap") {
          checked.push({ kind: "past-cap" });
          continue;
        }
        const one =
          file.kind === "path"
            ? yield* checkPath(file.path)
            : checkPasted(file.name, file.size, file.bytes);
        if (one.kind === "file") {
          usable += 1;
        }
        checked.push(one);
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
    yield* tokens.followSignedIn(sessions);
    // An account not `signed-in` now is swept again once it is (a sign-in,
    // or `Accounts` confirming it).
    const signedInAccounts = new Set(sessions.map((session) => session.accountId));
    removals.keepOnly(signedInAccounts);
    unsentRemoval.keepOnly(signedInAccounts);
    for (const session of sessions) {
      if (!tokens.isRefused(session.token)) {
        yield* startWaiting(session.accountId, ["sign-in"]);
        yield* removals.sweepIfDue(session.accountId);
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
        yield* removals.sweep(session.accountId);
      }
    }),
  );

  /**
   * Uploads again every attachment of the drafts `pick` names (and, with
   * `only`, only those) whose upload is old enough that the server's sweep
   * is near (`isUploadAging`): from its path, still unchanged, or its
   * pasted bytes, the old upload removed; or, when its file changed or went
   * away, it needs adding again (`withNeedsAddingAgain`). The caller holds
   * `sendLock`, so no send queues the old upload meanwhile. Returns the
   * keys of the drafts it changed.
   */
  const refreshAgedUploads = (
    pick: (key: string) => boolean,
    only?: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const changed = new Set<string>();
      for (const [key, draft] of (yield* Ref.get(state)).drafts) {
        if (!pick(key)) {
          continue;
        }
        for (const attachment of draft.attachments) {
          if (
            !isUploadAging(attachment, now) ||
            (only !== undefined && !only.includes(attachment.id)) ||
            attachment.fileId === null
          ) {
            continue;
          }
          const unchanged =
            attachment.source !== null && (yield* isSourceUnchanged(attachment.source));
          // Its upload stops; one starting finishes recording its id first.
          yield* FiberMap.remove(jobs, attachment.id);
          yield* update((held) =>
            withAttachment(
              held,
              key,
              attachment.id,
              unchanged ? withUploadAgain : withNeedsAddingAgain,
            ),
          );
          if (unchanged) {
            // The new upload removes the old one before it starts (`uploadSteps`).
            agedUploads.set(attachment.id, attachment.fileId);
            yield* startUpload(key, attachment.id, false);
          } else {
            yield* removals.removeSoon(draft.place, attachment.fileId);
          }
          changed.add(key);
        }
      }
      return [...changed];
    });

  // Every few minutes, so a draft left open past a day still sends its
  // files; a send checks its own files first too (`send`).
  yield* Effect.forkIn(
    Effect.forever(
      Effect.sleep(uploadRefreshCheckMillis).pipe(
        Effect.andThen(refreshAgedUploads(() => true).pipe(Semaphore.withPermit(sendLock))),
        // A send that waited for a file that now needs adding again ends.
        Effect.flatMap((keys) => Effect.forEach(keys, settleSend, { discard: true })),
      ),
    ),
    scope,
  );

  const send = (
    place: DraftPlace,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    alsoInChannel: boolean,
    draftId: string | null = null,
  ): Effect.Effect<AttachmentsSendResult> =>
    Effect.gen(function* () {
      const key = draftKeyOf(place);
      const asked = draftOf(yield* Ref.get(state), place);
      if (asked.sending !== null) {
        return sendResult("busy", null);
      }
      const chosen = sendableIds(asked, attachmentIds);
      if (chosen.length === 0 && text.trim().length === 0) {
        return sendResult("nothing-to-send", null);
      }
      // Files whose upload is near the server's sweep go again first; the
      // send then waits for them like any upload, or has a problem when one
      // needs adding again.
      yield* refreshAgedUploads((candidate) => candidate === key, chosen);
      const draft = draftOf(yield* Ref.get(state), place);
      if (!canSendChosen(draft, chosen)) {
        return sendResult("has-problems", null);
      }
      const prepared = yield* messages.prepareSend(
        place,
        place.parentMessageId === null
          ? null
          : { parentMessageId: place.parentMessageId, alsoInChannel },
        draftId,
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
        yield* removals.removeSoon(place, held.fileId);
      }
      yield* takeAged(place, id);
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
          yield* removals.removeSoon(place, held.fileId);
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
    durationMillis: number | null = null,
    pages: number | null = null,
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
                // The size and the length go with the start, so only before it.
                ...(held.fileId === null && sized ? { width, height } : {}),
                ...(held.fileId === null && durationMillis !== null && held.media !== null
                  ? { durationMillis }
                  : {}),
                ...(held.fileId === null && pages !== null && held.media !== null ? { pages } : {}),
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
      if (held === undefined || held.source === null) {
        return null;
      }
      if (held.kind === null) {
        // A video's poster and length, a sound's length, and a PDF's first
        // page and number of pages, are read from the whole file, as the
        // window's player or reader reads it; never another file's. Only
        // up to `mediaSourceMaxSize`: past it the file is not held in
        // memory, and its upload goes with no poster, length or pages.
        return mediaFamilyOf(held.media) !== null
          ? ((yield* readWhole(held.source, mediaSourceMaxSize)) ?? null)
          : null;
      }
      const bytes = yield* readWhole(held.source, previewSourceMaxSize);
      // Never handed over when its header says a picture too large to
      // decode, or no size: the window would refuse it anyway.
      return bytes !== undefined &&
        canDecodeForPreview(imageSizeOf(bytes.subarray(0, imageHeaderBytes)))
        ? bytes
        : null;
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
     * `previewWaitMillis`. A video's poster comes the same way, with its
     * length; a sound's length with no preview.
     */
    setPreview(
      place: DraftPlace,
      id: string,
      preview: Uint8Array | null,
      width: number | null,
      height: number | null,
      /** A video's or a sound's length, as the window's player read it; ignored for an image. */
      durationMillis?: number | null,
      /** A PDF's number of pages, as the window's reader counted it; ignored for an image. */
      pages?: number | null,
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
      /** The kept draft the text was written as, which goes with the message. */
      draftId?: string | null,
    ): Effect.Effect<AttachmentsSendResult>;
    /**
     * The bytes of the image attachment `id`, for the window to make its
     * preview from: at most `previewSourceMaxSize`, and only when its
     * header says a size it may decode (`canDecodeForPreview`); `null`
     * otherwise. For a video, a sound or a PDF, the whole file (at most
     * `mediaSourceMaxSize`, else `null`), for the window's player to read its poster and length
     * (a sound: its length; a PDF: its first page and number of pages)
     * from, when the window has no `File` of it (one added with the
     * chooser).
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
