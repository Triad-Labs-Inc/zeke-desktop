import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Stream } from "effect";
import { queueRetryDelay } from "../slack/slackLiveQueue.ts";
import { decodePushJob, type PushJob, type PushWork } from "./pushJobs.ts";
import type { PushResult } from "./pushService.ts";

/**
 * The push queue (`zeke-desktop-push`): the jobs the writes leave for
 * mobile pushes (`pushJobs.ts`), ids only, consumed by this same Worker
 * (`pushService.ts`). Declared only for a Worker with a database, by the
 * same decision as the Slack queues (`Server.ts`), so the plan and the
 * running Worker agree; under `alchemy dev` it is Alchemy's local queue.
 *
 * - A small batch (10) with a 1 second wait: a push waits at most about a
 *   second before it is sent, and a batch's jobs go out side by side.
 * - A job tried again is a `retry` of its message with APNs' delay; after
 *   `maxRetries` the queue drops it: a push hours late is worse than none.
 */
const pushQueueName = "zeke-desktop-push";

const pushQueueSettings = {
  batchSize: 10,
  maxRetries: 5,
  maxWaitTime: "1 second",
  retryDelay: "30 seconds",
} as const;

/** Declares the queue and answers it with the producer the writes send to. */
export const connectPushQueue = Effect.gen(function* () {
  const queue = yield* Cloudflare.Queues.Queue("PushQueue", { name: pushQueueName });
  const writer = yield* Cloudflare.Queues.WriteQueue(queue);
  const work: PushWork = {
    enqueue: (jobs) =>
      jobs.length === 0
        ? Effect.void
        : writer.sendBatch(jobs.map((body) => ({ body }))).pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.catch(() => Effect.logWarning("Push jobs could not be sent to the queue.")),
          ),
  };
  return { queue, work };
});

/** Consumes the queue with `deliver`, each job of a batch on its own. */
export const consumePushQueue = (
  queue: Cloudflare.Queues.Queue,
  deliver: (job: PushJob) => Effect.Effect<PushResult>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, pushQueueSettings, (stream) =>
    Effect.gen(function* () {
      const messages = Array.from(yield* Stream.runCollect(stream));
      yield* Effect.forEach(
        messages,
        (message) =>
          Effect.gen(function* () {
            const job = decodePushJob(message.body);
            if (Option.isNone(job)) {
              message.ack();
              return;
            }
            const result = yield* deliver(job.value);
            if (result.retryInSeconds === null) {
              message.ack();
            } else {
              message.retry({ delaySeconds: queueRetryDelay(result.retryInSeconds) });
            }
          }),
        { concurrency: 5, discard: true },
      );
    }),
  );
