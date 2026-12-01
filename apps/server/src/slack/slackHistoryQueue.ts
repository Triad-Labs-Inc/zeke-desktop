import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Schema, Stream } from "effect";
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
  return { queue, enqueueHistory, sendHistory };
});

/**
 * Consumes the queue with `step` (the Slack service's `takeHistoryStep`):
 * each message's step, then the next step sent (`enqueueHistory`) or the
 * message retried after the step's delay.
 */
export const consumeSlackHistoryQueue = (
  queue: Cloudflare.Queues.Queue,
  step: (copyId: string) => Effect.Effect<HistoryStepResult>,
  sendHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<boolean>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, historyQueueSettings, (stream) =>
    Stream.runForEach(stream, (message) =>
      Effect.gen(function* () {
        const decoded = decodeHistoryStepMessage(message.body);
        if (Option.isNone(decoded)) {
          message.ack();
          return;
        }
        const result = yield* step(decoded.value.copyId);
        if (result.kind === "retry") {
          message.retry({ delaySeconds: Math.ceil(result.seconds) + 1 });
          return;
        }
        if (result.kind === "next" && !(yield* sendHistory([decoded.value.copyId]))) {
          // The next step was not taken: this message comes back instead.
          message.retry({ delaySeconds: nextStepRetrySeconds });
          return;
        }
        message.ack();
      }),
    ),
  );
