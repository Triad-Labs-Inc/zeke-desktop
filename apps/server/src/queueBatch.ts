import { Effect, Option } from "effect";

/**
 * What the Worker's queue consumers share: the retry delay rule, and the
 * loop that runs one batch of id-only jobs (`push/pushQueue.ts`,
 * `docs/docProjectionQueue.ts`).
 */

/**
 * The longest delay a queue message may be retried with: 24 hours
 * ("`delaySeconds` when sending or retrying: 24 hours",
 * https://developers.cloudflare.com/queues/platform/limits/). The Slack
 * inbox keeps a row's delay within it too (`settleSlackInboxRow`); a row
 * due later would come back sooner, find itself not due, and be retried
 * for what is left (`slackInboxRowsWaiting`).
 */
export const queueRetryMaxSeconds = 24 * 60 * 60;

/** The queue's delay for a job due in `seconds`: a second more, so it arrives due, at most the cap. */
export const queueRetryDelay = (seconds: number) =>
  Math.min(Math.max(Math.ceil(seconds) + 1, 1), queueRetryMaxSeconds);

/** The part of a queue message a batch consumer uses. */
export interface QueueJobMessage {
  readonly body: unknown;
  readonly ack: () => void;
  readonly retry: (options: { readonly delaySeconds: number }) => void;
}

/**
 * Runs one batch: each body decoded with `decode` (a body that is no job
 * is acknowledged), jobs whose `repeatKey` already came in this batch
 * acknowledged unrun (`undefined` is never a repeat), and every other job
 * handled side by side, at most `concurrency` at once. `handle` answers
 * `null` to acknowledge, or the seconds to retry after.
 */
export const runJobBatch = <Job>(
  messages: ReadonlyArray<QueueJobMessage>,
  options: {
    readonly decode: (body: unknown) => Option.Option<Job>;
    readonly repeatKey: (job: Job) => string | undefined;
    readonly handle: (job: Job) => Effect.Effect<number | null>;
    readonly concurrency: number;
  },
) => {
  const seen = new Set<string>();
  return Effect.forEach(
    messages,
    (message) =>
      Effect.gen(function* () {
        const job = options.decode(message.body);
        if (Option.isNone(job)) {
          message.ack();
          return;
        }
        const key = options.repeatKey(job.value);
        if (key !== undefined) {
          if (seen.has(key)) {
            message.ack();
            return;
          }
          seen.add(key);
        }
        const retryInSeconds = yield* options.handle(job.value);
        if (retryInSeconds === null) {
          message.ack();
        } else {
          message.retry({ delaySeconds: queueRetryDelay(retryInSeconds) });
        }
      }),
    { concurrency: options.concurrency, discard: true },
  );
};
