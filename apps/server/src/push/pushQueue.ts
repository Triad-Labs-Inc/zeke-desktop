import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Stream } from "effect";
import { queueRetryDelay } from "../slack/slackLiveQueue.ts";
import { decodePushJob, type DelayedPushJob, type PushJob, type PushWork } from "./pushJobs.ts";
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
 * - A person's badge jobs in one batch go once (`isRepeatedBadge`).
 * - A job tried again is a `retry` of its message with APNs' delay; after
 *   `maxRetries` the queue drops it: a push hours late is worse than none.
 */
const pushQueueName = "zeke-desktop-push";

/** Cloudflare Queues `sendBatch` cap: at most 100 messages per call. */
export const pushQueueMaxBatchMessages = 100;

/**
 * Sends delayed per-device retry jobs in chunks of at most
 * {@link pushQueueMaxBatchMessages}, returning `false` if any chunk fails
 * (if an earlier chunk landed before a later one failed, the caller's
 * whole-job retry trades a possible duplicate—softened by the collapse
 * ID—for never dropping pending devices).
 */
export const sendDelayedPushJobs = (
  retries: ReadonlyArray<DelayedPushJob>,
  sendBatch: (
    messages: ReadonlyArray<{ readonly body: PushJob; readonly delaySeconds: number }>,
  ) => Promise<unknown>,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (let start = 0; start < retries.length; start += pushQueueMaxBatchMessages) {
      const chunk = retries
        .slice(start, start + pushQueueMaxBatchMessages)
        .map(({ job, delaySeconds }) => ({
          body: job,
          delaySeconds: queueRetryDelay(delaySeconds),
        }));
      yield* Effect.tryPromise(() => sendBatch(chunk));
    }
    return true;
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Delayed push jobs could not be sent to the queue.").pipe(Effect.as(false)),
    ),
  );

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
    enqueueDelayed: (retries) =>
      retries.length === 0
        ? Effect.succeed(true)
        : writer.raw.pipe(
            Effect.flatMap((rawQueue) =>
              sendDelayedPushJobs(retries, (messages) => rawQueue.sendBatch(messages)),
            ),
            Effect.provide(RuntimeContext.phantom),
          ),
  };
  return { queue, work };
});

/**
 * Whether `job` is a person's badge job after their first in the batch
 * (`seen` keeps whose came): one count and one push serve them all. A
 * retry for one device is never repeated.
 */
export const isRepeatedBadge = (job: PushJob, seen: Set<string>) => {
  if (job.kind !== "badge" || job.targetDeviceId !== undefined) {
    return false;
  }
  if (seen.has(job.userId)) {
    return true;
  }
  seen.add(job.userId);
  return false;
};

/** Consumes the queue with `deliver`: each job of a batch on its own, a person's badges once. */
export const consumePushQueue = (
  queue: Cloudflare.Queues.Queue,
  deliver: (job: PushJob) => Effect.Effect<PushResult>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, pushQueueSettings, (stream) =>
    Effect.gen(function* () {
      const messages = Array.from(yield* Stream.runCollect(stream));
      const badgeUsers = new Set<string>();
      yield* Effect.forEach(
        messages,
        (message) =>
          Effect.gen(function* () {
            const job = decodePushJob(message.body);
            if (Option.isNone(job) || isRepeatedBadge(job.value, badgeUsers)) {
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
