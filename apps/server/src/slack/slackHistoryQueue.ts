import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Schema, Stream } from "effect";
import type { EmojiImportStepResult } from "./slackEmojiImport.ts";
import type { FileStepResult } from "./slackFiles.ts";
import type { HistoryStepResult } from "./slackHistory.ts";

/**
 * The history queue (`zeke-desktop-slack-history`): the steps of Slack
 * history copies, by their `slack_history_copies` row id, consumed by
 * this same Worker. A queue of its own, so a long copy never delays live
 * messages (`slackLiveQueue.ts`). Declared only for a Worker with a
 * database, by the same decision as the live queue; under `alchemy dev`
 * it is Alchemy's local queue.
 *
 * - One message per batch (`batchSize: 1`), up to five batches at once
 *   (`maxConcurrency: 5`): Slack's limits are per workspace, and its
 *   `Retry-After` pauses a workspace's method for every consumer
 *   (`slack_pauses`), so copies of different workspaces go side by side.
 *   Two steps of one copy never write twice: each saves over the version
 *   it read.
 * - A step done sends the next as a new message; a step to try again
 *   later (Slack's `Retry-After`, a failure) is a `retry` of its message
 *   with that delay, which counts toward `maxRetries`. A next step the
 *   queue does not take retries the message instead, after 30 seconds:
 *   the step runs again from the saved copy, so it is not left for the
 *   sweep. A message dropped after the retries loses nothing: the copy's
 *   state is in Postgres, and the hourly sweep sends a copy that has not
 *   moved for a while again.
 * - It also carries the file copy's steps (`slackFiles.ts`), by the id of
 *   a message from Slack with files to copy (`{ slackFilesOf }`): one file
 *   a step, the next sent as a new message, so a file's bytes never hold
 *   up the live queue, and the files of a history copy's step come right
 *   after it. A Worker from before files acks such a message unread; the
 *   hourly sweep sends the files again (`listStuckSlackFiles`).
 * - And the uploads of a post of files to Slack (`slackOutbound.ts`), by
 *   its `slack_outbound` job id (`{ slackUploadsFor }`): one file a step,
 *   the next sent as a new message, the share handed back to the live
 *   queue, so an upload of up to 100 MiB never holds the live queue's one
 *   lane. A Worker from before acks such a message unread; the live queue
 *   hands the uploads over again when the post comes due.
 * - And the steps of an import of Slack's custom emoji
 *   (`slackEmojiImport.ts`), by its `slack_emoji_imports` row id
 *   (`{ slackEmojiImportOf }`): a few emoji a step, the next sent as a new
 *   message. A Worker from before acks such a message unread; the hourly
 *   sweep sends an import that has not moved again.
 */
export const slackHistoryQueueName = "zeke-desktop-slack-history";

const historyQueueSettings = {
  batchSize: 1,
  maxConcurrency: 5,
  maxRetries: 100,
  maxWaitTime: "1 second",
  retryDelay: "30 seconds",
} as const;

/** How soon a step whose next step the queue did not take runs again. */
const nextStepRetrySeconds = 30;

const HistoryStepMessage = Schema.Struct({ copyId: Schema.String });
const decodeHistoryStepMessage = Schema.decodeUnknownOption(HistoryStepMessage);
const FileStepMessage = Schema.Struct({ slackFilesOf: Schema.String });
const decodeFileStepMessage = Schema.decodeUnknownOption(FileStepMessage);
const UploadStepMessage = Schema.Struct({ slackUploadsFor: Schema.String });
const decodeUploadStepMessage = Schema.decodeUnknownOption(UploadStepMessage);
const EmojiImportStepMessage = Schema.Struct({ slackEmojiImportOf: Schema.String });
const decodeEmojiImportStepMessage = Schema.decodeUnknownOption(EmojiImportStepMessage);

/** Declares the queue and answers it with the producer its steps send to. */
export const connectSlackHistoryQueue = Effect.gen(function* () {
  const queue = yield* Cloudflare.Queues.Queue("SlackHistoryQueue", {
    name: slackHistoryQueueName,
  });
  const writer = yield* Cloudflare.Queues.WriteQueue(queue);
  /** Sends the copies' steps; answers whether the queue took them. */
  const sendHistory = (copyIds: ReadonlyArray<string>): Effect.Effect<boolean> =>
    copyIds.length === 0
      ? Effect.succeed(true)
      : writer.sendBatch(copyIds.map((copyId) => ({ body: { copyId } }))).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning(
              "A Slack history step could not be sent to the queue; it is tried again.",
            ).pipe(Effect.as(false)),
          ),
        );
  const enqueueHistory = (copyIds: ReadonlyArray<string>) =>
    sendHistory(copyIds).pipe(Effect.asVoid);
  const enqueueSlackFiles = (messageIds: ReadonlyArray<string>) =>
    messageIds.length === 0
      ? Effect.void
      : writer
          .sendBatch(messageIds.map((messageId) => ({ body: { slackFilesOf: messageId } })))
          .pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.catch(() =>
              Effect.logWarning(
                "Slack files could not be sent to the queue; the sweep sends them.",
              ),
            ),
          );
  const enqueueSlackUploads = (jobIds: ReadonlyArray<string>) =>
    jobIds.length === 0
      ? Effect.void
      : writer.sendBatch(jobIds.map((jobId) => ({ body: { slackUploadsFor: jobId } }))).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.catch(() =>
            Effect.logWarning(
              "Uploads to Slack could not be sent to the queue; the live queue sends them again.",
            ),
          ),
        );
  const enqueueEmojiImport = (importIds: ReadonlyArray<string>) =>
    importIds.length === 0
      ? Effect.void
      : writer
          .sendBatch(importIds.map((importId) => ({ body: { slackEmojiImportOf: importId } })))
          .pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.catch(() =>
              Effect.logWarning(
                "A Slack emoji import's step could not be sent to the queue; the sweep sends it.",
              ),
            ),
          );
  return {
    queue,
    enqueueHistory,
    sendHistory,
    enqueueSlackFiles,
    enqueueSlackUploads,
    enqueueEmojiImport,
  };
});

/** What one step of any kind answers: the same three outcomes for every kind. */
type StepResult = HistoryStepResult | FileStepResult | EmojiImportStepResult;

/**
 * The steps the queue carries, each by the id its message names: a history
 * copy's (`copyId`), a message's Slack files (`slackFilesOf`), a post's
 * uploads (`slackUploadsFor`) and an import of Slack's emoji
 * (`slackEmojiImportOf`).
 */
export interface SlackHistoryQueueSteps {
  readonly history: (copyId: string) => Effect.Effect<HistoryStepResult>;
  /** Sends history steps; answers whether the queue took them. */
  readonly sendHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<boolean>;
  readonly files: (messageId: string) => Effect.Effect<FileStepResult>;
  readonly enqueueSlackFiles: (messageIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly uploads: (jobId: string) => Effect.Effect<FileStepResult>;
  readonly emojiImport: (importId: string) => Effect.Effect<EmojiImportStepResult>;
  readonly enqueueEmojiImport: (importIds: ReadonlyArray<string>) => Effect.Effect<void>;
}

/** One kind of message: how its id is read, its step, and how its next step is sent. */
interface StepKind {
  readonly idOf: (body: unknown) => Option.Option<string>;
  readonly step: (id: string) => Effect.Effect<StepResult>;
  /**
   * Sends the next step of `id`, answering whether the queue took it;
   * `undefined` for a kind whose step sends its next itself.
   */
  readonly sendNext: ((id: string) => Effect.Effect<boolean>) | undefined;
}

const takenAlways = (send: (ids: ReadonlyArray<string>) => Effect.Effect<void>) => (id: string) =>
  send([id]).pipe(Effect.as(true));

/** The kinds, in the order a message's body is tried; a body none reads is acked. */
const stepKindsOf = (steps: SlackHistoryQueueSteps): ReadonlyArray<StepKind> => [
  {
    idOf: (body) => Option.map(decodeFileStepMessage(body), (message) => message.slackFilesOf),
    step: steps.files,
    sendNext: takenAlways(steps.enqueueSlackFiles),
  },
  {
    idOf: (body) => Option.map(decodeUploadStepMessage(body), (message) => message.slackUploadsFor),
    step: steps.uploads,
    // The next upload, or the share, is sent by the step itself.
    sendNext: undefined,
  },
  {
    idOf: (body) =>
      Option.map(decodeEmojiImportStepMessage(body), (message) => message.slackEmojiImportOf),
    step: steps.emojiImport,
    sendNext: takenAlways(steps.enqueueEmojiImport),
  },
  {
    idOf: (body) => Option.map(decodeHistoryStepMessage(body), (message) => message.copyId),
    step: steps.history,
    sendNext: (copyId) => steps.sendHistory([copyId]),
  },
];

/**
 * Consumes the queue with `steps`: each message's step, then its next step
 * sent or the message retried after the step's delay. A next step the
 * queue does not take retries the message instead, after 30 seconds.
 */
export const consumeSlackHistoryQueue = (
  queue: Cloudflare.Queues.Queue,
  steps: SlackHistoryQueueSteps,
) => {
  const kinds = stepKindsOf(steps);
  return Cloudflare.Queues.consumeQueueMessages(queue, historyQueueSettings, (stream) =>
    Stream.runForEach(stream, (message) =>
      Effect.gen(function* () {
        for (const kind of kinds) {
          const id = kind.idOf(message.body);
          if (Option.isNone(id)) {
            continue;
          }
          const result = yield* kind.step(id.value);
          if (result.kind === "retry") {
            message.retry({ delaySeconds: Math.ceil(result.seconds) + 1 });
            return;
          }
          if (
            result.kind === "next" &&
            kind.sendNext !== undefined &&
            !(yield* kind.sendNext(id.value))
          ) {
            message.retry({ delaySeconds: nextStepRetrySeconds });
            return;
          }
          message.ack();
          return;
        }
        message.ack();
      }),
    ),
  );
};
