import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Schema, Stream } from "effect";
import type { InboxResult } from "./slackInbound.ts";
import type { OutboundResult } from "./slackOutbound.ts";
import { type ReadMarkResult, readMarkKeyString } from "./slackReadMarks.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * The live queue (`zeke-desktop-slack-live`): the Slack events the events
 * address stored, by their `slack_inbox` row id, the jobs Zeke's
 * writes leave for Slack, by their `slack_outbound` id, and read marks for
 * Slack, by the ids of one person in one channel, consumed by this same
 * Worker. Both directions share it on purpose: one consumer at a time
 * works both, so a post's answer is mapped before the event of that post
 * is read (unless the answer was lost), and a member's messages go to
 * Slack in the order they were written, as Slack's come in. Declared only for a Worker with a database, by the same
 * decision as the message files' bucket (`serverDatabase.ts`), so the plan
 * and the running Worker agree; under `alchemy dev` it is Alchemy's local
 * queue.
 *
 * - `maxConcurrency: 1`: one batch at a time, worked in Slack's order
 *   (`slackInbound.ts`), so live messages keep their arrival order.
 * - A small batch (10) with a 1 second wait: an event waits at most about
 *   a second before it is worked.
 * - A row tried again later is a `retry` of its message with Slack's
 *   `Retry-After` or the backoff as its delay; a retry or an ack called
 *   first wins over the batch's own ack
 *   (https://developers.cloudflare.com/queues/configuration/batching-retries/).
 *   The inbox counts its own attempts (`slackInboxMaxAttempts`), but
 *   every `retry()` also counts toward the queue's `maxRetries` (20),
 *   the ones that count no attempt included (a row held for its
 *   boundary or for history, a row not claimable yet). A long hold can
 *   use them up, and the queue then drops the message: the hourly sweep
 *   sends the row again.
 * - A row the batch could not claim (a lease a crashed batch left, a row
 *   not due yet) is retried until it can be, never acked and left to the
 *   sweep; a delay is at most {@link queueRetryMaxSeconds}.
 * - The hourly sweep sends again any row whose message was lost.
 */
export const slackLiveQueueName = "zeke-desktop-slack-live";

const liveQueueSettings = {
  batchSize: 10,
  maxConcurrency: 1,
  maxRetries: 20,
  maxWaitTime: "1 second",
  retryDelay: "30 seconds",
} as const;

/**
 * The longest delay a queue message may be retried with: 24 hours
 * ("`delaySeconds` when sending or retrying: 24 hours",
 * https://developers.cloudflare.com/queues/platform/limits/). The inbox
 * keeps a row's delay within it too (`settleSlackInboxRow`); a row due
 * later would come back sooner, find itself not due, and be retried for
 * what is left (`slackInboxRowsWaiting`).
 */
export const queueRetryMaxSeconds = 24 * 60 * 60;

/** The queue's delay for a row due in `seconds`: a second more, so it arrives due, at most the cap. */
export const queueRetryDelay = (seconds: number) =>
  Math.min(Math.max(Math.ceil(seconds) + 1, 1), queueRetryMaxSeconds);

const EventMessage = Schema.Struct({ rowId: Schema.String });
const AuthorsMessage = Schema.Struct({ authorsOf: Schema.String });
const OutboundMessage = Schema.Struct({ outboundId: Schema.String });
const ReadMarkMessage = Schema.Struct({
  readMark: Schema.Struct({
    workspaceId: Schema.String,
    channelId: Schema.String,
    userId: Schema.String,
  }),
});
const decodeEventMessage = Schema.decodeUnknownOption(EventMessage);
const decodeAuthorsMessage = Schema.decodeUnknownOption(AuthorsMessage);
const decodeOutboundMessage = Schema.decodeUnknownOption(OutboundMessage);
const decodeReadMarkMessage = Schema.decodeUnknownOption(ReadMarkMessage);

/** Declares the queue and answers it with the producer the events address sends to. */
export const connectSlackLiveQueue = Effect.gen(function* () {
  const queue = yield* Cloudflare.Queues.Queue("SlackLiveQueue", { name: slackLiveQueueName });
  const writer = yield* Cloudflare.Queues.WriteQueue(queue);
  const work: Pick<
    SlackWork,
    "enqueue" | "enqueueAuthors" | "enqueueOutbound" | "enqueueReadMarks"
  > = {
    enqueue: (rowIds) =>
      rowIds.length === 0
        ? Effect.void
        : writer.sendBatch(rowIds.map((rowId) => ({ body: { rowId } }))).pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.catch(() =>
              Effect.logWarning(
                "Slack events could not be sent to the queue; the sweep sends them.",
              ),
            ),
          ),
    enqueueAuthors: (workspaceIds) =>
      workspaceIds.length === 0
        ? Effect.void
        : writer
            .sendBatch(workspaceIds.map((workspaceId) => ({ body: { authorsOf: workspaceId } })))
            .pipe(
              Effect.provide(RuntimeContext.phantom),
              Effect.catch(() =>
                Effect.logWarning(
                  "A rewrite of Slack authors could not be sent to the queue; the sweep sends it.",
                ),
              ),
            ),
    enqueueOutbound: (jobIds) =>
      jobIds.length === 0
        ? Effect.void
        : writer.sendBatch(jobIds.map((outboundId) => ({ body: { outboundId } }))).pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.catch(() =>
              Effect.logWarning(
                "Jobs to Slack could not be sent to the queue; the sweep sends them.",
              ),
            ),
          ),
    enqueueReadMarks: (keys) =>
      keys.length === 0
        ? Effect.void
        : writer
            .sendBatch(
              keys.map((key) => ({
                body: {
                  readMark: {
                    workspaceId: key.workspaceId,
                    channelId: key.channelId,
                    userId: key.userId,
                  },
                },
              })),
            )
            .pipe(
              Effect.provide(RuntimeContext.phantom),
              Effect.catch(() =>
                Effect.logWarning("Read marks for Slack could not be sent to the queue."),
              ),
            ),
  };
  return { queue, work };
});

/**
 * Consumes the queue with `take` (the Slack service's `takeEvents`):
 * each batch's row ids go to it together, and a message whose row is due
 * again is retried with that delay (a second more, so it arrives once the
 * row is due). A workspace's rewrite of Slack authors runs one pass per
 * workspace named in the batch (`rewriteAuthors`, the Slack service's,
 * which sends its own next message while more waits, so a long rewrite
 * never runs out of the queue's retries). The batch's jobs to Slack go to
 * `takeOutbound` (the Slack service's), before its events: they are Zeke's
 * writes, older than any event of them. Read marks for Slack go to
 * `takeReadMarks` (the Slack service's) last, one person and channel each,
 * the batch's messages of the same one together: a mark that waits comes
 * back with its delay (`slackReadMarks.ts`), and the others are dropped.
 */
export const consumeSlackLiveQueue = (
  queue: Cloudflare.Queues.Queue,
  take: (rowIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<InboxResult>>,
  rewriteAuthors: (workspaceId: string) => Effect.Effect<void>,
  takeOutbound: (jobIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<OutboundResult>>,
  takeReadMarks: (
    keys: ReadonlyArray<typeof ReadMarkMessage.Type.readMark>,
  ) => Effect.Effect<ReadonlyArray<ReadMarkResult>>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, liveQueueSettings, (stream) =>
    Effect.gen(function* () {
      const messages = Array.from(yield* Stream.runCollect(stream));
      const byRow = new Map<string, Array<Cloudflare.Queues.Message>>();
      const byJob = new Map<string, Array<Cloudflare.Queues.Message>>();
      const authorsOf = new Set<string>();
      const byMark = new Map<
        string,
        {
          readonly key: typeof ReadMarkMessage.Type.readMark;
          readonly messages: Array<Cloudflare.Queues.Message>;
        }
      >();
      for (const message of messages) {
        const readMark = decodeReadMarkMessage(message.body);
        if (Option.isSome(readMark)) {
          const key = readMark.value.readMark;
          const entry = byMark.get(readMarkKeyString(key)) ?? { key, messages: [] };
          entry.messages.push(message);
          byMark.set(readMarkKeyString(key), entry);
          continue;
        }
        const outbound = decodeOutboundMessage(message.body);
        if (Option.isSome(outbound)) {
          const jobId = outbound.value.outboundId;
          byJob.set(jobId, [...(byJob.get(jobId) ?? []), message]);
          continue;
        }
        const authors = decodeAuthorsMessage(message.body);
        if (Option.isSome(authors)) {
          authorsOf.add(authors.value.authorsOf);
          message.ack();
          continue;
        }
        const decoded = decodeEventMessage(message.body);
        if (Option.isNone(decoded)) {
          message.ack();
          continue;
        }
        byRow.set(decoded.value.rowId, [...(byRow.get(decoded.value.rowId) ?? []), message]);
      }
      for (const workspaceId of authorsOf) {
        yield* rewriteAuthors(workspaceId);
      }
      const jobs = yield* takeOutbound([...byJob.keys()]);
      for (const result of jobs) {
        if (result.retryInSeconds === null) {
          continue;
        }
        for (const message of byJob.get(result.jobId) ?? []) {
          message.retry({ delaySeconds: queueRetryDelay(result.retryInSeconds) });
        }
      }
      const results = yield* take([...byRow.keys()]);
      for (const result of results) {
        if (result.retryInSeconds === null) {
          continue;
        }
        for (const message of byRow.get(result.rowId) ?? []) {
          message.retry({ delaySeconds: queueRetryDelay(result.retryInSeconds) });
        }
      }
      const marks = yield* takeReadMarks([...byMark.values()].map((entry) => entry.key));
      for (const result of marks) {
        const entry = byMark.get(readMarkKeyString(result.key));
        if (entry === undefined || result.retryInSeconds === null) {
          continue;
        }
        // One message comes back for the mark; the batch's others are acked.
        const [first] = entry.messages;
        first?.retry({ delaySeconds: queueRetryDelay(result.retryInSeconds) });
      }
    }),
  );
