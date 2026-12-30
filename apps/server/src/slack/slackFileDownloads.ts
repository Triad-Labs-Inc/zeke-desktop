import {
  type ChannelAccess,
  type Database,
  findSlackFileToDownload,
  pauseSlackMethod,
  slackPauseLeft,
} from "@zeke/db";
import {
  type ChannelNotFound,
  type FileNotFound,
  SlackFileTryLater,
  SlackFileUnreachable,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import {
  detectExecutable,
  executableSniffLength,
  isBlockedFileName,
} from "@zeke/shared/messageFileRules";
import { slackFileTryLaterSentence, slackFileUnreachableSentence } from "@zeke/shared/slackFiles";
import { Duration, Effect, Exit, Predicate, Result } from "effect";
import type { TimeoutError } from "effect/Cause";
import { channelNotFound } from "../Channels.ts";
import { fileNotFound } from "../MessageFiles.ts";
import { databaseFailures } from "../Workspaces.ts";
import type { SlackApi } from "./slackApi.ts";
import { judgeSlackFile } from "./slackFiles.ts";
import { type SlackFileReaderSource, slackFileReadersFor } from "./slackFileReaders.ts";

/**
 * Downloading a Slack file left in Slack through Zeke's server, storing
 * nothing: the route (`slackFileRoutes.ts`) hands the person's
 * `ChannelAccess`, this finds the file (`findSlackFileToDownload`: a file
 * of a message they can read, left in Slack too large to copy or after its
 * copy failed, of an active link of that very channel), reads it again
 * from Slack with the first reader that can (`slackFileReaders.ts`), and
 * answers its bytes as Slack's file host streams them, with the size
 * `files.info` said, which the route holds the stream to (`exactLength`).
 *
 * For each reader, in order, at most four:
 *
 * 1. `files.info` (Tier 4, `files:read`,
 *    https://docs.slack.dev/reference/methods/files.info): a `429` pauses
 *    the method for the workspace (`pauseSlackMethod`) and answers "try
 *    later"; Slack out of reach answers "try later" too; `file_deleted`
 *    stops, nobody can reach it; any other refusal (`file_not_found` for a
 *    person who cannot see it, a dead token, which `withReadToken` marks,
 *    a missing scope, not in the channel) moves to the next reader.
 * 2. The answer judged as the copy judges it (`judgeSlackFile`); a file
 *    this reader may not read moves to the next. A name `files.info`
 *    gives that is a program's or an installer's (`isBlockedFileName`) is
 *    the one 404: Zeke never hands out a program, only "Open in Slack".
 * 3. The bytes (`url_private_download`, through `fetchSlackFile`: only on
 *    `files.slack.com`, at most three redirects there, the token sent
 *    to each hop only after its host is checked, `accept-encoding:
 *    identity`, 30 seconds for the headers, and a `content-length` past
 *    `files.info`'s size refused,
 *    https://docs.slack.dev/messaging/working-with-files): a refusal moves
 *    to the next reader; a `429` pauses `files.download` and answers "try
 *    later"; a 5xx or no answer answers "try later". Its first bytes are
 *    judged as they stream (`refusingPrograms`): a program's
 *    (`detectExecutable`) fails the stream before any of them leaves.
 *
 * A pause of either method already running answers "try later" before
 * any call. No reader that reads it answers that nobody can reach it.
 * Everything before the stream has {@link SlackFileDownloadTiming.budget}
 * (20 seconds), else "try later", and a body Slack's file host answered
 * just as it ran out is cancelled, so its connection is not left open;
 * the stream itself has no deadline and no
 * cap besides its exact length, and nothing of it is held: a person on a
 * slow link may take as long as they need.
 *
 * What one download costs: two queries for the file and its link, one for
 * each pause, one per source for its readers, then per reader tried one
 * `files.info` and at most one download. Nothing is written but a pause,
 * a dead token's mark, and nothing is stored.
 *
 * Logs are fixed sentences: never a token, a name, an id or an address.
 */

/** How long a download may take before its bytes start to stream (tests make it short). */
export interface SlackFileDownloadTiming {
  readonly budget: Duration.Duration;
}

export const defaultSlackFileDownloadTiming: SlackFileDownloadTiming = {
  budget: Duration.seconds(20),
};

/** The pause names `slack_pauses` keeps for the two reads: as the file copy's. */
const infoPause = "files.info";
const downloadPause = "files.download";

/** How long to say to wait when Slack is out of reach or slow, in seconds. */
const unavailableWaitSeconds = 60;

/** A Slack file's bytes, ready to stream: its exact size and the name it is stored under. */
export interface SlackFileDownload {
  readonly body: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly name: string;
}

export type SlackFileDownloadFailure =
  ChannelNotFound | FileNotFound | SlackFileUnreachable | SlackFileTryLater | WorkspacesUnavailable;

export interface SlackFileDownloadDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  readonly sources: ReadonlyArray<SlackFileReaderSource>;
  readonly timing?: SlackFileDownloadTiming;
}

/**
 * `body` with its first `length` bytes held back until they are all in
 * (or the body ends), then judged: a program's (`detectExecutable`)
 * errors the stream before any of its bytes leaves, so the download fails
 * and nothing of the program reaches the person. The answer's headers
 * still go at once: the stream has no deadline, and a held head would
 * make one.
 */
export const refusingPrograms = (
  body: ReadableStream<Uint8Array>,
  length: number,
): ReadableStream<Uint8Array> => {
  let held: Uint8Array | null = new Uint8Array(0);
  const judge = (controller: TransformStreamDefaultController<Uint8Array>) => {
    const head = held ?? new Uint8Array(0);
    held = null;
    if (detectExecutable(head)) {
      controller.error(new Error("A Slack file to download is a program."));
      return;
    }
    if (head.length > 0) {
      controller.enqueue(head);
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        if (held === null) {
          controller.enqueue(chunk);
          return;
        }
        const joined = new Uint8Array(held.length + chunk.length);
        joined.set(held);
        joined.set(chunk, held.length);
        held = joined;
        if (held.length >= length) {
          judge(controller);
        }
      },
      flush: (controller) => {
        if (held !== null) {
          judge(controller);
        }
      },
    }),
  );
};

const unreachable = new SlackFileUnreachable({ message: slackFileUnreachableSentence });

const tryLater = (seconds: number) =>
  new SlackFileTryLater({
    message: slackFileTryLaterSentence,
    retryAfterSeconds: Math.max(1, Math.ceil(seconds)),
  });

export const makeSlackFileDownloads = (deps: SlackFileDownloadDeps) => {
  const { slackApi } = deps;
  const timing = deps.timing ?? defaultSlackFileDownloadTiming;

  /** Everything before the stream (see the top of this file). */
  const open = (
    access: ChannelAccess,
    input: { readonly messageId: string; readonly position: number },
    /** Told each body Slack's file host answered, the moment it did. */
    onAnswer: (body: ReadableStream<Uint8Array>) => void,
  ) =>
    Effect.gen(function* () {
      const found = yield* deps.run(findSlackFileToDownload(access, input)).pipe(
        Effect.catchTags({
          NoChannelAccess: () => Effect.fail(channelNotFound),
          MessageFileNotFound: () => Effect.fail(fileNotFound),
        }),
      );
      const { linked } = found;
      const paused = Math.max(
        yield* deps.run(slackPauseLeft(linked.workspaceId, infoPause)),
        yield* deps.run(slackPauseLeft(linked.workspaceId, downloadPause)),
      );
      if (paused > 0) {
        return yield* tryLater(paused);
      }
      const readers = yield* slackFileReadersFor(deps.sources, {
        linked,
        authorSlackUserId: found.authorSlackUserId,
      });
      for (const reader of readers) {
        const info = yield* reader
          .use((token) => slackApi.fileInfo(token, found.slackFileId))
          .pipe(Effect.result);
        if (Result.isFailure(info)) {
          const failure = info.failure;
          if (Predicate.isTagged(failure, "SlackRateLimited")) {
            yield* deps.run(
              pauseSlackMethod(linked.workspaceId, infoPause, failure.retryAfterSeconds),
            );
            yield* Effect.logWarning("Reading a Slack file to download was rate limited.");
            return yield* tryLater(failure.retryAfterSeconds);
          }
          if (Predicate.isTagged(failure, "SlackUnavailable")) {
            return yield* tryLater(unavailableWaitSeconds);
          }
          if (Predicate.isTagged(failure, "SlackRefused") && failure.code === "file_deleted") {
            yield* Effect.logInfo("A Slack file to download was deleted in Slack.");
            return yield* unreachable;
          }
          // A dead or unreadable token was marked; any other refusal tries
          // the next reader.
          continue;
        }
        const judged = judgeSlackFile(info.success, found.slackFileId, linked);
        if (judged.kind === "refused") {
          continue;
        }
        if (info.success.name !== null && isBlockedFileName(info.success.name)) {
          return yield* fileNotFound;
        }
        const bytes = yield* reader
          .use((token) =>
            slackApi
              .downloadFile(token, judged.url, judged.size)
              .pipe(Effect.tap((answer) => Effect.sync(() => onAnswer(answer.body)))),
          )
          .pipe(Effect.result);
        if (Result.isFailure(bytes)) {
          const failure = bytes.failure;
          if (Predicate.isTagged(failure, "SlackRateLimited")) {
            yield* deps.run(
              pauseSlackMethod(linked.workspaceId, downloadPause, failure.retryAfterSeconds),
            );
            yield* Effect.logWarning("Slack's file host rate limited a download.");
            return yield* tryLater(failure.retryAfterSeconds);
          }
          if (Predicate.isTagged(failure, "SlackUnavailable")) {
            return yield* tryLater(unavailableWaitSeconds);
          }
          continue;
        }
        // A program's first bytes never leave: the stream fails before them.
        return {
          body: refusingPrograms(bytes.success.body, Math.min(judged.size, executableSniffLength)),
          size: judged.size,
          name: found.name,
        };
      }
      yield* Effect.logInfo("No connected Slack account could read a Slack file to download.");
      return yield* unreachable;
    });

  /**
   * The bytes of the Slack file at `position` of message `messageId`, for
   * the person whose `access` it is (see the top of this file).
   */
  const downloadFile = (
    access: ChannelAccess,
    input: { readonly messageId: string; readonly position: number },
  ): Effect.Effect<SlackFileDownload, SlackFileDownloadFailure> =>
    Effect.suspend(() => {
      // The body Slack's file host answered, once it did: when the budget
      // runs out just then, `open` is interrupted and its answer dropped,
      // so the body is cancelled here, or its connection stays open.
      let answered: ReadableStream<Uint8Array> | undefined;
      return open(access, input, (body) => {
        answered = body;
      }).pipe(
        Effect.timeoutOrElse({
          duration: timing.budget,
          orElse: () =>
            Effect.logWarning("A Slack file to download took too long to start.").pipe(
              Effect.andThen(Effect.fail(tryLater(unavailableWaitSeconds))),
            ),
        }),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) || answered === undefined
            ? Effect.void
            : Effect.sync(() => void answered?.cancel().catch(() => {})),
        ),
        Effect.catchTags(databaseFailures),
      );
    });

  return { downloadFile };
};
