import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Schema, Stream } from "effect";
import type { InboxResult } from "./slackInbound.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * The live queue (`zeke-desktop-slack-live`): the Slack events the events
 * address stored, by their `slack_inbox` row id, consumed by this same
 * Worker. Declared only for a Worker with a database, by the same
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
 *   The inbox counts the attempts itself (`slackInboxMaxAttempts`), so
 *   the queue's `maxRetries` is set above it and never drops a row first.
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

const EventMessage = Schema.Struct({ rowId: Schema.String });
const AuthorsMessage = Schema.Struct({ authorsOf: Schema.String });
const decodeEventMessage = Schema.decodeUnknownOption(EventMessage);
const decodeAuthorsMessage = Schema.decodeUnknownOption(AuthorsMessage);

/** Declares the queue and answers it with the producer the events address sends to. */
export const connectSlackLiveQueue = Effect.gen(function* () {
  const queue = yield* Cloudflare.Queues.Queue("SlackLiveQueue", { name: slackLiveQueueName });
  const writer = yield* Cloudflare.Queues.WriteQueue(queue);
  const work: SlackWork = {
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
 * never runs out of the queue's retries).
 */
export const consumeSlackLiveQueue = (
  queue: Cloudflare.Queues.Queue,
  take: (rowIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<InboxResult>>,
  rewriteAuthors: (workspaceId: string) => Effect.Effect<void>,
) =>
  Cloudflare.Queues.consumeQueueMessages(queue, liveQueueSettings, (stream) =>
    Effect.gen(function* () {
      const messages = Array.from(yield* Stream.runCollect(stream));
      const byRow = new Map<string, Array<Cloudflare.Queues.Message>>();
      const authorsOf = new Set<string>();
      for (const message of messages) {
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
      const results = yield* take([...byRow.keys()]);
      for (const result of results) {
        if (result.retryInSeconds === null) {
          continue;
        }
        for (const message of byRow.get(result.rowId) ?? []) {
          message.retry({ delaySeconds: Math.ceil(result.retryInSeconds) + 1 });
        }
      }
    }),
  );
