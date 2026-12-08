import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Schema, Stream } from "effect";
import type { DmPromotionStepResult } from "./slackDmPromotion.ts";
import type { DmRemovalStepResult } from "./slackDmRemoval.ts";
import type { SlackDmPromotionTarget, SlackDmRemovalTarget } from "./slackDmRules.ts";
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
 *   queue, so an upload of up to 1 GiB never holds the live queue's one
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
const DmRemovalStepMessage = Schema.Struct({
  slackDmRemovalFor: Schema.Struct({
    workspaceId: Schema.String,
    userId: Schema.String,
  }),
});
const decodeDmRemovalStepMessage = Schema.decodeUnknownOption(DmRemovalStepMessage);
const DmPromotionStepMessage = Schema.Struct({
  slackDmPromotionFor: Schema.Struct({
    workspaceId: Schema.String,
    afterChannelId: Schema.NullOr(Schema.String),
  }),
});
const decodeDmPromotionStepMessage = Schema.decodeUnknownOption(DmPromotionStepMessage);

/** Declares the queue and answers it with the producer its steps send to. */
export const connectSlackHistoryQueue = Effect.gen(function* () {
  const queue = yield* Cloudflare.Queues.Queue("SlackHistoryQueue", {
    name: slackHistoryQueueName,
  });
  const writer = yield* Cloudflare.Queues.WriteQueue(queue);
  const makeBatchSender = <T>(wrap: (item: T) => Record<string, unknown>, warning: string) => {
    const send = (items: ReadonlyArray<T>): Effect.Effect<boolean> =>
      items.length === 0
        ? Effect.succeed(true)
        : writer.sendBatch(items.map((item) => ({ body: wrap(item) }))).pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.as(true),
            Effect.catch(() => Effect.logWarning(warning).pipe(Effect.as(false))),
          );
    const enqueue = (items: ReadonlyArray<T>) => send(items).pipe(Effect.asVoid);
    return { send, enqueue };
  };
  const history = makeBatchSender(
    (copyId: string) => ({ copyId }),
    "A Slack history step could not be sent to the queue; it is tried again.",
  );
  const slackFiles = makeBatchSender(
    (messageId: string) => ({ slackFilesOf: messageId }),
    "Slack files could not be sent to the queue; the sweep sends them.",
  );
  const slackUploads = makeBatchSender(
    (jobId: string) => ({ slackUploadsFor: jobId }),
    "Uploads to Slack could not be sent to the queue; the live queue sends them again.",
  );
  const emojiImport = makeBatchSender(
    (importId: string) => ({ slackEmojiImportOf: importId }),
    "A Slack emoji import's step could not be sent to the queue; the sweep sends it.",
  );
  const dmRemoval = makeBatchSender(
    (target: SlackDmRemovalTarget) => ({ slackDmRemovalFor: target }),
    "A Slack DM copy removal step could not be sent to the queue; the sweep sends it.",
  );
  const dmPromotion = makeBatchSender(
    (target: SlackDmPromotionTarget) => ({ slackDmPromotionFor: target }),
    "A Slack DM participant promotion continuation could not be sent to the queue; it is tried again.",
  );
  return {
    queue,
    enqueueHistory: history.enqueue,
    sendHistory: history.send,
    enqueueSlackFiles: slackFiles.enqueue,
    enqueueSlackUploads: slackUploads.enqueue,
    enqueueEmojiImport: emojiImport.enqueue,
    enqueueDmRemoval: dmRemoval.enqueue,
    enqueueDmPromotion: dmPromotion.enqueue,
    sendDmPromotion: dmPromotion.send,
  };
});

/** Minimal outcome every queue step returns. */
type StepOutcome =
  | { readonly kind: "done" | "ended" }
  | { readonly kind: "next" }
  | { readonly kind: "retry"; readonly seconds: number };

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
  readonly dmRemoval: (target: SlackDmRemovalTarget) => Effect.Effect<DmRemovalStepResult>;
  readonly enqueueDmRemoval: (targets: ReadonlyArray<SlackDmRemovalTarget>) => Effect.Effect<void>;
  readonly dmPromotion: (target: SlackDmPromotionTarget) => Effect.Effect<DmPromotionStepResult>;
  /** Sends DM promotion continuations; answers whether the queue took them. */
  readonly sendDmPromotion: (
    targets: ReadonlyArray<SlackDmPromotionTarget>,
  ) => Effect.Effect<boolean>;
}

/** Minimal queue message handle used by step dispatchers. */
interface QueueMessageHandle {
  readonly ack: () => void;
  readonly retry: (options: { readonly delaySeconds: number }) => void;
}

/** Runs one step result against `message`, retrying on delay or rejected next-step handoff. */
const settleStep = (
  result: StepOutcome,
  sendNext: (() => Effect.Effect<boolean>) | undefined,
  message: QueueMessageHandle,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (result.kind === "retry") {
      message.retry({ delaySeconds: Math.ceil(result.seconds) + 1 });
      return;
    }
    if (result.kind === "next" && sendNext !== undefined && !(yield* sendNext())) {
      message.retry({ delaySeconds: nextStepRetrySeconds });
      return;
    }
    message.ack();
  });

/**
 * Handles one queued DM promotion message: retries on `"retry"` or if handing
 * off the next continuation cursor fails (`sendDmPromotion` returns `false`),
 * and acknowledges only when finished or the continuation was accepted.
 */
export const handleDmPromotionMessage = (
  target: SlackDmPromotionTarget,
  steps: Pick<SlackHistoryQueueSteps, "dmPromotion" | "sendDmPromotion">,
  message: QueueMessageHandle,
) =>
  steps
    .dmPromotion(target)
    .pipe(
      Effect.flatMap((result) =>
        settleStep(
          result,
          result.kind === "next"
            ? () =>
                steps.sendDmPromotion([
                  { workspaceId: target.workspaceId, afterChannelId: result.afterChannelId },
                ])
            : undefined,
          message,
        ),
      ),
    );

/** One kind of queue message: recognizes its body and runs + settles its step. */
type StepHandler = (
  body: unknown,
  message: QueueMessageHandle,
) => Option.Option<Effect.Effect<void>>;

const makeStepHandler =
  <T>(
    decode: (body: unknown) => Option.Option<T>,
    run: (payload: T) => Effect.Effect<StepOutcome>,
    sendNext: ((payload: T) => Effect.Effect<boolean>) | undefined,
  ): StepHandler =>
  (body, message) =>
    Option.map(decode(body), (payload) =>
      run(payload).pipe(
        Effect.flatMap((result) =>
          settleStep(result, sendNext === undefined ? undefined : () => sendNext(payload), message),
        ),
      ),
    );

const takenAlways =
  <T>(send: (items: ReadonlyArray<T>) => Effect.Effect<void>) =>
  (item: T) =>
    send([item]).pipe(Effect.as(true));

/** The kinds, in the order a message's body is tried; a body none reads is acked. */
const stepHandlersOf = (steps: SlackHistoryQueueSteps): ReadonlyArray<StepHandler> => [
  makeStepHandler(
    (body) => Option.map(decodeDmRemovalStepMessage(body), (m) => m.slackDmRemovalFor),
    steps.dmRemoval,
    takenAlways(steps.enqueueDmRemoval),
  ),
  (body, message) =>
    Option.map(decodeDmPromotionStepMessage(body), (m) =>
      handleDmPromotionMessage(m.slackDmPromotionFor, steps, message),
    ),
  makeStepHandler(
    (body) => Option.map(decodeFileStepMessage(body), (m) => m.slackFilesOf),
    steps.files,
    takenAlways(steps.enqueueSlackFiles),
  ),
  makeStepHandler(
    (body) => Option.map(decodeUploadStepMessage(body), (m) => m.slackUploadsFor),
    steps.uploads,
    // The next upload, or the share, is sent by the step itself.
    undefined,
  ),
  makeStepHandler(
    (body) => Option.map(decodeEmojiImportStepMessage(body), (m) => m.slackEmojiImportOf),
    steps.emojiImport,
    takenAlways(steps.enqueueEmojiImport),
  ),
  makeStepHandler(
    (body) => Option.map(decodeHistoryStepMessage(body), (m) => m.copyId),
    steps.history,
    (copyId) => steps.sendHistory([copyId]),
  ),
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
  const handlers = stepHandlersOf(steps);
  return Cloudflare.Queues.consumeQueueMessages(queue, historyQueueSettings, (stream) =>
    Stream.runForEach(stream, (message) => {
      for (const handle of handlers) {
        const matched = handle(message.body, message);
        if (Option.isSome(matched)) {
          return matched.value;
        }
      }
      message.ack();
      return Effect.void;
    }),
  );
};
