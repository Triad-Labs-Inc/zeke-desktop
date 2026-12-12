import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy";
import { Effect, Stream } from "effect";
import { type QueueJobMessage, runJobBatch } from "../queueBatch.ts";
import { hasServerDatabase } from "../serverDatabase.ts";
import {
  decodeDocProjectionJob,
  type DocProjectionJob,
  docProjectionRepeatKey,
} from "./docProjectionJobs.ts";

/**
 * The doc projection queue (`zeke-desktop-doc-projection`): a doc room
 * (`DocRoom.ts`) sends a job (`docProjectionJobs.ts`, ids only) a few
 * seconds after an edit, and this same Worker consumes it
 * (`docProjectionService.ts`), bringing the doc's readable copy in
 * Postgres up to date. The Worker also sends a `delete` job when a doc
 * delete could not reach the doc's room at once, so the room's bytes are
 * still wiped. Declared only for a Worker with a database, by the
 * same decision as the push queue (`Server.ts`); under `alchemy dev` it
 * is Alchemy's local queue.
 *
 * NEVER rename this queue (its logical id or its name) while Alchemy's
 * queue rename fix (alchemy-run/alchemy#4125) is unreleased: a rename
 * today deletes the queue and creates a new one, dropping the jobs in it
 * and breaking the producer binding of every doc room until the deploy
 * finishes.
 *
 * - A batch of 10 with a 2 second wait: a projection waits about two
 *   seconds, and a doc's jobs in one batch run once.
 * - A job whose room or database could not be reached is a `retry` after
 *   30 seconds; after `maxRetries` (about five minutes) the queue drops
 *   it. The room's next edit sends a dropped `project` job again; nothing
 *   sends a dropped `delete` job again, and the deleted doc's bytes stay
 *   in its room, which nothing reaches any more.
 */
const docProjectionQueueId = "DocProjectionQueue";
const docProjectionQueueName = "zeke-desktop-doc-projection";

const docProjectionQueueSettings = {
  batchSize: 10,
  maxRetries: 10,
  maxWaitTime: "2 seconds",
  retryDelay: "30 seconds",
} as const;

/** The queue, declared. Every caller gets the same resource (one logical id). */
export const connectDocProjectionQueue = Cloudflare.Queues.Queue(docProjectionQueueId, {
  name: docProjectionQueueName,
});

/** Sends one projection job; fails when the queue refused it. */
export type SendDocProjection = (
  job: DocProjectionJob,
) => Effect.Effect<void, unknown, RuntimeContext>;

/** For a Worker without a database: a job goes nowhere, and counts as sent. */
const sendNowhere: SendDocProjection = () => Effect.void;

/**
 * The producer a doc room (or the Worker, for `delete` jobs) sends its
 * jobs with; for a Worker without a database it sends nowhere, since
 * there is no readable copy to update. A doc room's setup runs this, so
 * the queue's producer binding sits on the Worker that hosts the rooms. It
 * brings its own native binding layer: a Durable Object's setup may only
 * ask for the services Alchemy gives every object.
 */
export const connectDocProjectionWriter = Effect.gen(function* () {
  if (!(yield* hasServerDatabase)) {
    return sendNowhere;
  }
  const writer = yield* Cloudflare.Queues.WriteQueue(yield* connectDocProjectionQueue);
  const send: SendDocProjection = (job) => writer.send(job);
  return send;
}).pipe(Effect.provide(Cloudflare.Queues.WriteQueueBinding));

/** What the consumer does with one job. */
export type DocProjectionOutcome = "ack" | "retry";

/** How long a job the consumer could not finish waits before its retry. */
const retryInSeconds = 30;

/**
 * Runs one batch with `handle`: each doc's jobs of one kind once, the rest
 * (and any body that is no job) acknowledged.
 */
export const runDocProjectionBatch = (
  messages: ReadonlyArray<QueueJobMessage>,
  handle: (job: DocProjectionJob) => Effect.Effect<DocProjectionOutcome>,
) =>
  runJobBatch(messages, {
    decode: decodeDocProjectionJob,
    repeatKey: docProjectionRepeatKey,
    handle: (job) =>
      handle(job).pipe(Effect.map((outcome) => (outcome === "ack" ? null : retryInSeconds))),
    concurrency: 5,
  });

/** Consumes the queue with `handle` ({@link runDocProjectionBatch}). */
export const consumeDocProjectionQueue = (
  queue: Cloudflare.Queues.Queue,
  handle: (job: DocProjectionJob) => Effect.Effect<DocProjectionOutcome>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, docProjectionQueueSettings, (stream) =>
    Stream.runCollect(stream).pipe(
      Effect.flatMap((messages) => runDocProjectionBatch(Array.from(messages), handle)),
    ),
  );
