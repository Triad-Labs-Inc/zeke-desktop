import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Stream } from "effect";
import { queueRetryDelay, runJobBatch } from "../queueBatch.ts";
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
 * - A person's badge jobs in one batch go once (`badgeRepeatKey`).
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
 * The key a person's badge jobs share in a batch: one count and one push
 * serve them all. A retry for one device, or any other job, has none and
 * is never a repeat.
 */
export const badgeRepeatKey = (job: PushJob): string | undefined =>
  job.kind === "badge" && job.targetDeviceId === undefined ? job.userId : undefined;

/** Consumes the queue with `deliver`: each job of a batch on its own, a person's badges once. */
export const consumePushQueue = (
  queue: Cloudflare.Queues.Queue,
  deliver: (job: PushJob) => Effect.Effect<PushResult>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, pushQueueSettings, (stream) =>
    Stream.runCollect(stream).pipe(
      Effect.flatMap((messages) =>
        runJobBatch(Array.from(messages), {
          decode: decodePushJob,
          repeatKey: badgeRepeatKey,
          handle: (job) => deliver(job).pipe(Effect.map((result) => result.retryInSeconds)),
          concurrency: 5,
        }),
      ),
    ),
  );
