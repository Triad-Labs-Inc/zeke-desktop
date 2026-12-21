import { Effect, Schema } from "effect";

/**
 * The push queue's jobs (`pushQueue.ts`): ids only, never a message's or a
 * comment's text, a doc's title or a device's token. The consumer
 * (`pushService.ts`) reads everything else from Postgres again, so a
 * message deleted, a person removed or a setting changed since the write
 * is honoured. `targetDeviceId` narrows a job to one device: the retry of
 * a delivery that failed for it alone, so the devices already reached are
 * not alerted twice.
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

/**
 * A new doc comment (`replyId: null`) or reply: its people are the write's
 * `inboxUserIds` (whose Inbox it reached), read again at delivery
 * (`listPushRecipientsForDocComment`), so a viewer, or someone who lost
 * `comment` since, hears nothing.
 */
export const DocCommentPushJob = Schema.Struct({
  kind: Schema.Literal("doc_comment"),
  workspaceId: Schema.String,
  docId: Schema.String,
  commentId: Schema.String,
  replyId: Schema.NullOr(Schema.String),
  userIds: Schema.Array(Schema.String),
  targetDeviceId: Schema.optionalKey(Schema.String),
});

export type DocCommentPushJob = typeof DocCommentPushJob.Type;

/**
 * A public link someone other than its owner turned on: the owner alone
 * hears of it, while it is still on (`readPushRecipientForDocPublicLink`).
 */
export const DocPublicLinkPushJob = Schema.Struct({
  kind: Schema.Literal("doc_public_link"),
  workspaceId: Schema.String,
  docId: Schema.String,
  enabledByUserId: Schema.String,
  targetDeviceId: Schema.optionalKey(Schema.String),
});

export type DocPublicLinkPushJob = typeof DocPublicLinkPushJob.Type;

/**
 * A saved message's reminder fired (`savedReminderSweep.ts`): its owner
 * alone hears of it, while the item is still theirs, in progress and
 * within reach, and their notifications are not paused
 * (`readPushRecipientForSavedReminder`).
 */
export const SavedReminderPushJob = Schema.Struct({
  kind: Schema.Literal("saved_reminder"),
  workspaceId: Schema.String,
  userId: Schema.String,
  savedItemId: Schema.String,
  channelId: Schema.String,
  messageId: Schema.String,
  remindedAt: Schema.String,
  targetDeviceId: Schema.optionalKey(Schema.String),
});

export type SavedReminderPushJob = typeof SavedReminderPushJob.Type;

/**
 * A badge-only push after the person read on some device: their phones get
 * their app badge as it is when the job runs, only where it differs from
 * the one last sent there. Queued a little later (`badgeJobDelaySeconds`)
 * so a burst of reads ends before it is counted.
 */
export const BadgePushJob = Schema.Struct({
  kind: Schema.Literal("badge"),
  userId: Schema.String,
  targetDeviceId: Schema.optionalKey(Schema.String),
});

export type BadgePushJob = typeof BadgePushJob.Type;

/**
 * How long a badge job waits on the queue (which adds a second,
 * `queueRetryDelay`): reads a few seconds apart cost one push, as a batch
 * keeps one badge job per person (`badgeRepeatKey`) and a count the phone
 * was already sent sends nothing.
 */
export const badgeJobDelaySeconds = 3;

export const PushJob = Schema.Union([
  MessagePushJob,
  ReactionPushJob,
  BadgePushJob,
  DocCommentPushJob,
  DocPublicLinkPushJob,
  SavedReminderPushJob,
]);

export type PushJob = typeof PushJob.Type;

export const decodePushJob = Schema.decodeUnknownOption(PushJob);

/** A job that waits `delaySeconds` on the queue first: a device's retry, or a badge job. */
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
   * Sends jobs that wait their delays first (per-device retries, badge
   * jobs). Returns whether the queue accepted them; `false` tells the
   * consumer to retry the original message rather than acknowledging and
   * losing unfinished work.
   */
  readonly enqueueDelayed: (jobs: ReadonlyArray<DelayedPushJob>) => Effect.Effect<boolean>;
}

/** For a server without the queue: nothing is sent. */
export const noPushWork: PushWork = {
  enqueue: () => Effect.void,
  enqueueDelayed: () => Effect.succeed(false),
};
