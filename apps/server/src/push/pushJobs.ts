import { Effect, Schema } from "effect";

/**
 * The push queue's jobs (`pushQueue.ts`): ids only, never a message's text
 * or a device's token. The consumer (`pushService.ts`) reads everything
 * else from Postgres again, so a message deleted, a person removed or a
 * setting changed since the write is honoured. `targetDeviceId` narrows a
 * job to one device: the retry of a delivery that failed for it alone, so
 * the devices already reached are not alerted twice.
 */
export const MessagePushJob = Schema.Struct({
  kind: Schema.Literal("message"),
  workspaceId: Schema.String,
  channelId: Schema.String,
  messageId: Schema.String,
  targetDeviceId: Schema.optionalKey(Schema.String),
});

export type MessagePushJob = typeof MessagePushJob.Type;

export const ReactionPushJob = Schema.Struct({
  kind: Schema.Literal("reaction"),
  workspaceId: Schema.String,
  channelId: Schema.String,
  messageId: Schema.String,
  reactorUserId: Schema.String,
  emoji: Schema.String,
  targetDeviceId: Schema.optionalKey(Schema.String),
});

export type ReactionPushJob = typeof ReactionPushJob.Type;

export const PushJob = Schema.Union([MessagePushJob, ReactionPushJob]);

export type PushJob = typeof PushJob.Type;

export const decodePushJob = Schema.decodeUnknownOption(PushJob);

/** A per-device retry job with the delay Apple (or our backoff) asked for. */
export interface DelayedPushJob {
  readonly job: PushJob;
  readonly delaySeconds: number;
}

/**
 * Where the routes and the Slack bridge hand push jobs: the push queue on
 * Cloudflare (`pushQueue.ts`), consumed by this same Worker. Tests give
 * their own, which keeps the jobs for the test to hand the consumer.
 */
export interface PushWork {
  /** Sends the jobs to the queue. Never fails: a job not sent is a push that does not show. */
  readonly enqueue: (jobs: ReadonlyArray<PushJob>) => Effect.Effect<void>;
  /**
   * Hands off per-device retry jobs with their requested delays. Returns
   * whether the queue accepted the batch; `false` tells the consumer to retry
   * the original message rather than acknowledging and losing unfinished work.
   */
  readonly enqueueRetries: (retries: ReadonlyArray<DelayedPushJob>) => Effect.Effect<boolean>;
}

/** For a server without the queue: nothing is sent. */
export const noPushWork: PushWork = {
  enqueue: () => Effect.void,
  enqueueRetries: () => Effect.succeed(false),
};
