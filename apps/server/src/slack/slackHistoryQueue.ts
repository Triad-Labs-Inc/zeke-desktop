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
 * - One message at a time (`batchSize: 1`, `maxConcurrency: 1`): a step
 *   reads Slack a few times and writes one transaction, and steps of
 *   every copy share Slack's rate limits per workspace.
 * - A step done sends the next as a new message; a step to try again
 *   later (Slack's `Retry-After`, a failure) is a `retry` of its message
 *   with that delay, which counts toward `maxRetries`. A message dropped
 *   after them loses nothing: the copy's state is in Postgres, and the
 *   hourly sweep sends a copy that has not moved for a while again.
 */
export const slackHistoryQueueName = "zeke-desktop-slack-history";

const historyQueueSettings = {
  batchSize: 1,
  maxConcurrency: 1,
  maxRetries: 100,
  maxWaitTime: "1 second",
  retryDelay: "30 seconds",
} as const;

const HistoryStepMessage = Schema.Struct({ copyId: Schema.String });
const decodeHistoryStepMessage = Schema.decodeUnknownOption(HistoryStepMessage);

/** Declares the queue and answers it with the producer its steps send to. */
export const connectSlackHistoryQueue = Effect.gen(function* () {
  const queue = yield* Cloudflare.Queues.Queue("SlackHistoryQueue", {
    name: slackHistoryQueueName,
  });
  const writer = yield* Cloudflare.Queues.WriteQueue(queue);
  const enqueueHistory = (copyIds: ReadonlyArray<string>) =>
    copyIds.length === 0
      ? Effect.void
      : writer.sendBatch(copyIds.map((copyId) => ({ body: { copyId } }))).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.catch(() =>
            Effect.logWarning(
              "A Slack history step could not be sent to the queue; the sweep sends it.",
            ),
          ),
        );
  return { queue, enqueueHistory };
});

/**
 * Consumes the queue with `step` (the Slack service's `takeHistoryStep`):
 * each message's step, then the next step sent (`enqueueHistory`) or the
 * message retried after the step's delay.
 */
export const consumeSlackHistoryQueue = (
  queue: Cloudflare.Queues.Queue,
  step: (copyId: string) => Effect.Effect<HistoryStepResult>,
  enqueueHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<void>,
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
        if (result.kind === "next") {
          yield* enqueueHistory([decoded.value.copyId]);
        }
        message.ack();
      }),
    ),
  );
