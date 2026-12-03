import {
  claimSlackFiles,
  type Database,
  dropSlackFiles,
  type DatabaseError,
  type FileObjects,
  finishSlackFileCopy,
  findSlackFileHolders,
  findSlackFileLink,
  type LinkedChannel,
  recordSlackFileUpload,
  removeSlackFileCopy,
  settleSlackFile,
  slackFilesDueIn,
  type SlackFileCopy,
  type SlackFileSettle,
  startSlackFileCopy,
} from "@zeke/db";
import { imageHeaderBytes, imageSizeOf } from "@zeke/shared/imageSizes";
import {
  detectExecutable,
  detectFileKind,
  detectMediaKind,
  type FileKind,
  executableSniffLength,
  filePieceSize,
  filePreviewMaxSize,
  isBlockedFileName,
  isPreviewKind,
  maxFileSize,
} from "@zeke/shared/messageFileRules";
import { Duration, Effect, Option, Predicate, type Redacted } from "effect";
import type { TimeoutError } from "effect/Cause";
import { readAtMost } from "../files/fileBodies.ts";
import { type FileStore, fileKeys, type StoredPiece } from "../FileStore.ts";
import { Rooms } from "../Rooms.ts";
import { tellSlackSyncChanged } from "../tellRooms.ts";
import type { SlackApi, SlackCallFailure, SlackFileInfo } from "./slackApi.ts";
import { backoffSeconds, RetryLater } from "./slackInbound.ts";

/**
 * The file copy: brings a Slack message's files into Zeke's own file
 * store, one file a step, on the history queue (`slackHistoryQueue.ts`),
 * so the live queue, which keeps Slack's messages in order, never waits
 * for bytes, and a big history's files never stall it. The message itself
 * was written at once, with a row per Slack file (`slack_files`); the
 * rules and the order that keeps every stored byte under a row are the
 * header of `slackFiles.ts` in `@zeke/db`.
 *
 * A step, for one message:
 *
 * 1. Leases the message's next due file (`claimSlackFiles`).
 * 2. Reads it again from Slack (`files.info`, Tier 4, with the first
 *    connected token that can read the channel, as every Slack read of the
 *    bridge): only a file Slack hosts (not a remote one, `external`), that
 *    Slack says is shared in the linked channel, of at most Zeke's
 *    `maxFileSize` and more than nothing, whose bytes are on one of
 *    Slack's file hosts (`isSlackFileAddress`), and whose name (the row's
 *    and the one `files.info` gives) is not a program's or an installer's
 *    (`isBlockedFileName`), is copied. Any other stays in Slack, shown
 *    with "Open in Slack".
 * 3. Streams its bytes (`url_private_download`, the token in the
 *    `Authorization` header and never sent to another host, redirects only
 *    to Slack's file hosts) into the store, a piece of `filePieceSize` at
 *    a time, held to the size `files.info` said: more bytes, or fewer,
 *    and the copy fails. Its kind comes from its first bytes alone
 *    (`detectFileKind`), its width and height from its own header
 *    (`imageSizeOf`), never from Slack's words; nothing is decoded. First
 *    bytes that say a program (`detectExecutable`) stop the copy before
 *    any piece is stored, and the file stays in Slack as `blocked`.
 * 4. For an image, Slack's small picture of it (`thumb_480`, else
 *    `thumb_360`), at most `filePreviewMaxSize` and of a preview kind by
 *    its bytes, is stored as its preview; one that does not pass is left
 *    out, and the window shows the whole picture or a placeholder.
 * 5. Attaches it to the message (`finishSlackFileCopy`), which takes the
 *    channel's next change, and tells the room `MessagesChanged`: a file
 *    copied notifies nobody, from history or live.
 *
 * The step hands the message to the queue again while it has files to
 * copy. A failure tries the file again later, with a backoff, at most
 * `slackFileMaxAttempts` times, then leaves it in Slack (`unreadable`);
 * Slack's `Retry-After` pauses `files.info` for every consumer and does
 * not count. What a failed copy stored is deleted, then its row.
 *
 * What a step costs: one `files.info`, one download of at most 1 GiB
 * (8 MiB held at a time), one of at most 256 KiB for a preview, at most
 * 131 store calls (start, 128 pieces of 8 MiB, finish, the preview), and in
 * the database the claim, the row, its upload id, one transaction of six
 * statements to attach it, and a check for more.
 *
 * Logs are fixed sentences: never a name, an id, a link or a byte.
 */

/** What the queue does with a file step's message. */
export type FileStepResult =
  /** Hand the message to the queue again now: it has more files to copy. */
  | { readonly kind: "next" }
  /** Deliver this step again after `seconds`. */
  | { readonly kind: "retry"; readonly seconds: number }
  /** Nothing more to do for the message now. */
  | { readonly kind: "ended" };

export interface SlackFilesDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  readonly rooms: Rooms["Service"];
  readonly store: FileStore["Service"];
  /** The live consumer's Slack reads (`makeSlackInbound`'s `reading`). */
  readonly readSlack: <A>(
    linked: LinkedChannel,
    method: string,
    attempts: number,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, RetryLater>;
  /** Deletes the bytes of files marked `removing`, then their rows. Never fails. */
  readonly removeFiles: (objects: ReadonlyArray<FileObjects>) => Effect.Effect<void>;
  /** {@link defaultFileCopyTiming} unless given. */
  readonly timing?: FileCopyTiming;
}

/**
 * The name Slack's pauses keep for reads of Slack's file host
 * (`slack_pauses`): a `429` from it waits out its `Retry-After` for every
 * copy of the workspace, apart from `files.info`'s.
 */
const downloadPause = "files.download";

/**
 * How long a copy may wait: `readStall`, how long Slack's file host may
 * go silent in the middle of a file; `deadline`, how long one copy takes
 * in all, from its start in the store to its attach, well inside the
 * claim's 15-minute lease (`claimSlackFiles`), so a copy never outlives
 * it (the attach is fenced by the claim as well), and inside a queue
 * consumer's own 15 minutes of wall time. A 1 GiB file from a host slower
 * than about 1.7 MiB/s fails the copy, which is tried again later, and
 * stays in Slack (`unreadable`, which can still be downloaded through
 * Zeke) once its tries are spent.
 */
export interface FileCopyTiming {
  readonly readStall: Duration.Duration;
  readonly deadline: Duration.Duration;
}

export const defaultFileCopyTiming: FileCopyTiming = {
  readStall: Duration.seconds(60),
  deadline: Duration.minutes(10),
};

/** Why a copy stopped before it landed: the file's settle. */
class CopyStopped {
  readonly _tag = "CopyStopped";
  constructor(readonly settle: SlackFileSettle) {}
}

const stopped = (settle: SlackFileSettle) => Effect.fail(new CopyStopped(settle));

/** A copy that failed for now: tried again after the backoff of its attempts. */
const tryAgain = (copy: SlackFileCopy) =>
  stopped({ kind: "retry", delaySeconds: backoffSeconds(copy.attempts), counted: true });

/**
 * Whether Slack's `files.info` answer `info` is a file whose bytes Zeke
 * may read for the Slack file `slackFileId` of the linked channel, shared
 * by the copy and the download (`slackFileDownloads.ts`): the same id; a
 * file Slack still holds and lets this token's person read (not a
 * tombstone, not one to check again, `file_access`); hosted by Slack (not
 * remote, `external`, nor hidden past a plan's limit); shared in the
 * linked Slack channel, so an id read from one channel's message never
 * reads a file of another one; of a safe size of at least one byte; with
 * the address of its bytes (which `fetchSlackFile` reads only on Slack's
 * file hosts). Else why not.
 */
export const judgeSlackFile = (
  info: SlackFileInfo,
  slackFileId: string,
  linked: LinkedChannel,
):
  | { readonly kind: "readable"; readonly size: number; readonly url: string }
  | { readonly kind: "refused"; readonly reason: "unreadable" | "not-hosted" } => {
  if (info.id !== slackFileId || info.mode === "tombstone" || info.mode === "file_access") {
    return { kind: "refused", reason: "unreadable" };
  }
  if (info.isExternal || info.mode === "external" || info.mode === "hidden_by_limit") {
    return { kind: "refused", reason: "not-hosted" };
  }
  if (!info.channelIds.includes(linked.slackChannelId)) {
    return { kind: "refused", reason: "not-hosted" };
  }
  const size = info.size;
  if (size === null || !Number.isSafeInteger(size) || size < 1) {
    return { kind: "refused", reason: "unreadable" };
  }
  if (info.downloadUrl === null) {
    return { kind: "refused", reason: "not-hosted" };
  }
  return { kind: "readable", size, url: info.downloadUrl };
};

/** The file Slack describes, as the copy may take it, or why it stays in Slack. */
const judge = (
  info: SlackFileInfo,
  copy: SlackFileCopy,
  linked: LinkedChannel,
): { readonly kind: "copy"; readonly size: number; readonly url: string } | SlackFileSettle => {
  if (isBlockedFileName(copy.name) || (info.name !== null && isBlockedFileName(info.name))) {
    return { kind: "in-slack", reason: "blocked" };
  }
  const judged = judgeSlackFile(info, copy.slackFileId, linked);
  if (judged.kind === "refused") {
    return { kind: "in-slack", reason: judged.reason };
  }
  if (judged.size > maxFileSize) {
    return { kind: "in-slack", reason: "too-large" };
  }
  return { kind: "copy", size: judged.size, url: judged.url };
};

/** Bytes gathered until a piece is full. */
class PieceBuffer {
  private readonly chunks: Array<Uint8Array> = [];
  private held = 0;
  get size() {
    return this.held;
  }
  push(chunk: Uint8Array) {
    this.chunks.push(chunk);
    this.held += chunk.length;
  }
  /** The first `length` bytes held, taken out. */
  take(length: number): Uint8Array {
    const out = new Uint8Array(length);
    let at = 0;
    while (at < length) {
      const chunk = this.chunks[0];
      if (chunk === undefined) {
        break;
      }
      const used = Math.min(chunk.length, length - at);
      out.set(chunk.subarray(0, used), at);
      at += used;
      if (used === chunk.length) {
        this.chunks.shift();
      } else {
        this.chunks[0] = chunk.subarray(used);
      }
    }
    this.held -= at;
    return out;
  }
}

/** Releases a reader's lock; one a pending read still holds stays held (its stream is cancelled). */
const releaseQuietly = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  try {
    reader.releaseLock();
  } catch {
    // A read still pending: the stream was cancelled, nothing more to do.
  }
};

/** One piece's bytes as the store takes them: a stream of exactly its length. */
const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

export const makeSlackFiles = (deps: SlackFilesDeps) => {
  const { slackApi, store } = deps;
  const timing = deps.timing ?? defaultFileCopyTiming;
  const readStallTimeout = timing.readStall;

  /** A query; a database failure tries the step again later. */
  const query = <A>(effect: Effect.Effect<A, DatabaseError, Database>) =>
    deps.run(effect).pipe(Effect.mapError(() => new RetryLater({ seconds: backoffSeconds(2) })));

  /** A Slack read with the channel's first token that answers; none when nobody could read it. */
  const readWithToken = <A>(
    linked: LinkedChannel,
    copy: SlackFileCopy,
    method: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) =>
    deps.readSlack(linked, method, copy.attempts, call).pipe(
      // Slack's `Retry-After` or pause is a wait; Slack out of reach a try.
      Effect.catchTag("RetryLater", (later) =>
        stopped({
          kind: "retry",
          delaySeconds: later.seconds,
          counted: later.rateLimited !== true,
        }),
      ),
      Effect.flatMap((answer) =>
        Option.isNone(answer) ? tryAgain(copy) : Effect.succeed(answer.value),
      ),
    );

  /**
   * Streams the file's bytes into the store's upload `uploadId` of
   * `key`, a piece of `filePieceSize` at a time, exactly `size` bytes;
   * answers the stored pieces and the first bytes, for the kind and the
   * header.
   */
  const streamInto = (
    body: ReadableStream<Uint8Array>,
    input: { readonly key: string; readonly uploadId: string; readonly size: number },
  ) =>
    Effect.gen(function* () {
      const reader = body.getReader();
      const buffer = new PieceBuffer();
      const pieces: Array<StoredPiece> = [];
      // The first bytes, for the kind and an image's header.
      const head = new Uint8Array(Math.min(input.size, imageHeaderBytes));
      // The first bytes are checked for a program once they are in, which
      // is long before the first piece fills and is stored.
      const sniffLength = Math.min(input.size, executableSniffLength);
      let headChecked = false;
      let received = 0;
      const storeHeld = (length: number) =>
        Effect.gen(function* () {
          const bytes = buffer.take(length);
          const piece = pieces.length + 1;
          const tag = yield* store.storePiece({
            key: input.key,
            uploadId: input.uploadId,
            piece,
            body: streamOf(bytes),
            length,
          });
          pieces.push({ piece, tag });
        });
      try {
        while (true) {
          const chunk = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: () => new CopyStopped({ kind: "retry", delaySeconds: 60, counted: true }),
          }).pipe(
            // A host that goes silent stops the copy: tried again later.
            Effect.timeoutOrElse({
              duration: readStallTimeout,
              orElse: () =>
                Effect.promise(() => reader.cancel().catch(() => {})).pipe(
                  Effect.andThen(stopped({ kind: "retry", delaySeconds: 60, counted: true })),
                ),
            }),
          );
          if (chunk.done) {
            break;
          }
          received += chunk.value.length;
          // More than Slack said: the copy stops, and what came is never kept.
          if (received > input.size) {
            yield* Effect.promise(() => reader.cancel().catch(() => {}));
            return yield* stopped({ kind: "in-slack", reason: "unreadable" });
          }
          if (received - chunk.value.length < head.length) {
            const at = received - chunk.value.length;
            head.set(chunk.value.subarray(0, head.length - at), at);
          }
          if (!headChecked && received >= sniffLength) {
            headChecked = true;
            if (detectExecutable(head.subarray(0, sniffLength))) {
              yield* Effect.promise(() => reader.cancel().catch(() => {}));
              return yield* stopped({ kind: "in-slack", reason: "blocked" });
            }
          }
          buffer.push(chunk.value);
          while (buffer.size >= filePieceSize) {
            yield* storeHeld(filePieceSize);
          }
        }
        if (received !== input.size) {
          return yield* stopped({ kind: "in-slack", reason: "unreadable" });
        }
        if (buffer.size > 0) {
          yield* storeHeld(buffer.size);
        }
        return { pieces, head };
      } finally {
        // An interrupted or stalled read may still be pending: cancel
        // first, which settles it, and never let the release throw.
        if (received !== input.size) {
          void reader.cancel().catch(() => {});
        }
        releaseQuietly(reader);
      }
    });

  /**
   * Slack's small picture of an image file, as its preview: at most
   * `filePreviewMaxSize`, a preview kind by its first bytes. `null` when
   * there is none, or it does not pass.
   */
  const previewOf = (
    linked: LinkedChannel,
    copy: SlackFileCopy,
    info: SlackFileInfo,
    kind: FileKind | null,
  ) =>
    Effect.gen(function* () {
      if (kind === null || info.thumbnailUrl === null) {
        return null;
      }
      const thumbnailUrl = info.thumbnailUrl;
      const answer = yield* deps
        .readSlack(linked, downloadPause, copy.attempts, (token) =>
          slackApi.downloadFile(token, thumbnailUrl, filePreviewMaxSize).pipe(
            // A picture refused is no failure of the call: no preview.
            Effect.catchTag("SlackFileRefused", () => Effect.succeed(null)),
          ),
        )
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(answer) || answer.value === null) {
        return null;
      }
      const { body } = answer.value;
      const bytes = yield* readAtMost(body, filePreviewMaxSize).pipe(
        Effect.map(Option.getOrUndefined),
        // A host that goes silent leaves the image without a preview.
        Effect.timeoutOrElse({
          duration: readStallTimeout,
          orElse: () =>
            Effect.promise(() => body.cancel().catch(() => {})).pipe(Effect.as(undefined)),
        }),
      );
      if (bytes === undefined || bytes.length === 0) {
        return null;
      }
      const previewKind = detectFileKind(bytes);
      if (previewKind === null || !isPreviewKind(previewKind)) {
        return null;
      }
      return { bytes, kind: previewKind };
    });

  /** Copies one leased file (see the top); fails with why it stopped. */
  const copyOne = (copy: SlackFileCopy) =>
    Effect.gen(function* () {
      const linked = yield* query(findSlackFileLink(copy));
      if (typeof linked === "string") {
        return yield* stopped({ kind: "in-slack", reason: "unlinked" });
      }
      if (linked.slackChannelPrivate && linked.channelVisibility === "public") {
        return yield* stopped({ kind: "in-slack", reason: "unlinked" });
      }
      const info = yield* readWithToken(linked, copy, "files.info", (token) =>
        slackApi.fileInfo(token, copy.slackFileId),
      );
      const judged = judge(info, copy, linked);
      if (judged.kind !== "copy") {
        return yield* stopped(judged);
      }
      const started = yield* query(
        startSlackFileCopy(copy, { size: judged.size, name: info.name }),
      );
      if (started.kind === "lost") {
        // The lease ended: another step has the file.
        return "lost" as const;
      }
      if (started.kind === "pool-full") {
        // The workspace's file storage is full: the file stays in Slack,
        // still downloadable through the server.
        return yield* stopped({ kind: "in-slack", reason: "pool-full" });
      }
      const fileId = started.fileId;
      const keys = fileKeys(copy.workspaceId, fileId);
      const discard = Effect.gen(function* () {
        const removed = yield* query(removeSlackFileCopy(copy, fileId)).pipe(
          Effect.orElseSucceed((): ReadonlyArray<FileObjects> => []),
        );
        yield* deps.removeFiles(removed);
      });
      return yield* Effect.gen(function* () {
        const uploadId = yield* store
          .startUpload(keys.file)
          .pipe(Effect.catchTag("FileStoreUnavailable", () => tryAgain(copy)));
        if (!(yield* query(recordSlackFileUpload(copy, { fileId, uploadId })))) {
          yield* store.abortUpload({ key: keys.file, uploadId }).pipe(Effect.ignore);
          return "lost" as const;
        }
        const body = yield* readWithToken(linked, copy, downloadPause, (token) =>
          slackApi
            .downloadFile(token, judged.url, judged.size)
            .pipe(Effect.catchTag("SlackFileRefused", () => Effect.succeed(null))),
        );
        if (body === null) {
          return yield* stopped({ kind: "in-slack", reason: "unreadable" });
        }
        // `content-length` is no judge of the size here (a proxy may
        // compress the answer, or drop it): `fetchSlackFile` refuses one
        // that says more than `files.info`, and the stream is held to that
        // size exactly.
        const streamed = yield* streamInto(body.body, {
          key: keys.file,
          uploadId,
          size: judged.size,
        }).pipe(Effect.catchTag("FileStoreUnavailable", () => tryAgain(copy)));
        yield* store
          .finishUpload({ key: keys.file, uploadId, pieces: streamed.pieces })
          .pipe(Effect.catchTag("FileStoreUnavailable", () => tryAgain(copy)));
        const kind = detectFileKind(streamed.head);
        const size = kind === null ? null : imageSizeOf(streamed.head);
        const preview = yield* previewOf(linked, copy, info, kind);
        let stored: { readonly size: number; readonly kind: "png" | "jpeg" | "webp" } | null = null;
        if (preview !== null) {
          stored = yield* store.put(keys.preview(1), preview.bytes).pipe(
            Effect.as({ size: preview.bytes.length, kind: preview.kind }),
            Effect.orElseSucceed(() => null),
          );
        }
        const finished = yield* query(
          finishSlackFileCopy(copy, {
            fileId,
            kind,
            // A video, a sound or a PDF plays or reads in Zeke too, with no
            // poster or length: Slack's word for them is not taken.
            media: detectMediaKind(streamed.head),
            width: size?.width ?? null,
            height: size?.height ?? null,
            preview: stored,
          }),
        );
        if (finished.kind === "copied") {
          yield* tellSlackSyncChanged(finished.place, finished.change).pipe(
            Effect.provideService(Rooms, deps.rooms),
          );
          return "copied" as const;
        }
        if (finished.kind === "gone") {
          yield* deps.removeFiles(finished.removed);
          return "gone" as const;
        }
        yield* discard;
        return "lost" as const;
      }).pipe(
        Effect.timeoutOrElse({
          duration: timing.deadline,
          orElse: () => tryAgain(copy),
        }),
        // What a copy that stopped stored is deleted, then its row.
        Effect.tapError(() => discard),
        Effect.catchTag("RetryLater", (later) =>
          stopped({ kind: "retry", delaySeconds: later.seconds, counted: true }),
        ),
      );
    });

  /** Settles a copy that stopped, telling the room when its file stays in Slack. */
  const settle = (copy: SlackFileCopy, outcome: SlackFileSettle) =>
    Effect.gen(function* () {
      const settled = yield* query(settleSlackFile(copy, outcome));
      if (settled.kind === "in-slack") {
        yield* tellSlackSyncChanged(settled.place, settled.change).pipe(
          Effect.provideService(Rooms, deps.rooms),
        );
        yield* Effect.logInfo("A Slack file stays in Slack.");
      }
      return settled;
    });

  /**
   * One step for message `messageId` (see the top). Never fails: a failure
   * tries the step again later.
   */
  const step = (messageId: string): Effect.Effect<FileStepResult> =>
    Effect.gen(function* () {
      // Next now, again once the earliest file backing off is due, or done:
      // a step never ends while a file of the message still waits.
      const whatIsLeft = query(slackFilesDueIn(messageId)).pipe(
        Effect.map((seconds): FileStepResult =>
          seconds === null
            ? { kind: "ended" }
            : seconds === 0
              ? { kind: "next" }
              : { kind: "retry", seconds },
        ),
      );
      const [copy] = yield* query(claimSlackFiles(messageId, 1));
      if (copy === undefined) {
        return yield* whatIsLeft;
      }
      const settleAs = (outcome: SlackFileSettle) =>
        settle(copy, outcome).pipe(
          Effect.map((settled) => ({ kind: "settled", settled }) as const),
        );
      const done = yield* copyOne(copy).pipe(
        Effect.map((kind) => ({ kind }) as const),
        Effect.catch((failure) =>
          failure instanceof CopyStopped
            ? settleAs(failure.settle)
            : Predicate.isTagged(failure, "RetryLater")
              ? settleAs({ kind: "retry", delaySeconds: failure.seconds, counted: true })
              : settleAs({
                  kind: "retry",
                  delaySeconds: backoffSeconds(copy.attempts),
                  counted: true,
                }),
        ),
      );
      if (done.kind === "copied") {
        yield* Effect.logInfo("A Slack file was copied.");
      }
      return yield* whatIsLeft;
    }).pipe(
      Effect.catchTag("RetryLater", (later) =>
        Effect.succeed<FileStepResult>({ kind: "retry", seconds: later.seconds }),
      ),
      Effect.catchDefect(() =>
        Effect.logError("A Slack file step failed; it is tried again later.").pipe(
          Effect.as<FileStepResult>({ kind: "retry", seconds: backoffSeconds(2) }),
        ),
      ),
    );

  /**
   * Slack's `file_deleted`, or `file_unshared` (`kind`), for Slack file
   * `slackFileId` of team `teamId`: the file leaves every Zeke message of
   * that workspace that holds it (`dropSlackFiles`, its copy's bytes
   * deleted after), or, unshared, every one whose Slack channel Slack no
   * longer shares it in: `files.info` once per link, with a reader of that
   * link, each link judged only by its own Slack channel in that answer (a
   * file Slack no longer has leaves the link's messages; no answer leaves
   * them as they are). Neither
   * event names a channel (https://docs.slack.dev/reference/events/file_deleted,
   * https://docs.slack.dev/reference/events/file_unshared). Run in the
   * events request's background: never fails, and a failure leaves the
   * file as it was, logged as a fixed sentence.
   */
  const removedInSlack = (input: {
    readonly teamId: string;
    readonly slackFileId: string;
    readonly kind: "deleted" | "unshared";
  }): Effect.Effect<void> =>
    Effect.gen(function* () {
      const holders = yield* deps.run(findSlackFileHolders(input));
      // One link at a time, each judged by its own reader: a reader sees
      // only the channels it is in, so another link's private channel
      // would be missing from its answer.
      const byLink = Map.groupBy(holders, (holder) => holder.linkId);
      for (const [linkId, ofLink] of byLink) {
        const linked = yield* deps.run(findSlackFileLink({ linkId }));
        if (typeof linked === "string") {
          continue;
        }
        if (input.kind === "unshared") {
          const info = yield* deps
            .readSlack(linked, "files.info", 1, (token) =>
              slackApi.fileInfo(token, input.slackFileId).pipe(
                Effect.map((answer): SlackFileInfo | null => answer),
                Effect.catchTag("SlackRefused", (refused) =>
                  refused.code === "file_not_found" || refused.code === "file_deleted"
                    ? Effect.succeed(null)
                    : Effect.fail(refused),
                ),
              ),
            )
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isNone(info)) {
            // No answer for this link: its copies stay.
            yield* Effect.logWarning("A Slack file unshared could not be read; it stays.");
            continue;
          }
          // Still shared in this link's Slack channel: it stays here.
          if (info.value !== null && info.value.channelIds.includes(linked.slackChannelId)) {
            continue;
          }
        }
        for (const holder of ofLink) {
          const dropped = yield* deps
            .run(dropSlackFiles(linked, { slackTs: holder.slackTs, keep: holder.keep }))
            .pipe(
              Effect.catchTags({
                SlackLinkChanged: () => Effect.succeed({ kind: "unlinked" } as const),
                SlackPersonGone: () => Effect.succeed({ kind: "unlinked" } as const),
              }),
            );
          if (dropped.kind === "dropped") {
            yield* deps.removeFiles(dropped.removed);
            yield* tellSlackSyncChanged(dropped.place, dropped.change).pipe(
              Effect.provideService(Rooms, deps.rooms),
            );
          }
        }
      }
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("A Slack file removed in Slack could not be removed in Zeke."),
      ),
      Effect.catchDefect(() =>
        Effect.logError("A Slack file removed in Slack could not be removed in Zeke."),
      ),
    );

  return { step, removedInSlack };
};
