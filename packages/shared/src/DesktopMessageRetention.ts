import { Schema } from "effect";
import { MessageRetentionEstimate } from "./MessageRetentionRoutes.ts";

/**
 * What the desktop window gets back from "Keep messages" (the choices and
 * words are `messageRetention.ts`): the main process sends these over IPC,
 * and never a token.
 */

/**
 * The answer to a change of the workspace's or a channel's choice:
 * whether the server saved it, and, when it did not, the sentence the
 * workspaces' or channels' notice now shows, so the confirmation that
 * asked can say it where the person pressed.
 */
export const MessageRetentionSaveAnswer = Schema.TaggedStruct("MessageRetentionSaveAnswer", {
  saved: Schema.Boolean,
  problem: Schema.NullOr(Schema.String),
});

export type MessageRetentionSaveAnswer = typeof MessageRetentionSaveAnswer.Type;

/**
 * What a shorter choice would delete now, for its confirmation: the
 * server's estimate, or `EstimateUnknown` when it could not be read (no
 * connection, a refusal, an account not confirmed). Nothing is kept: the
 * window asks while the confirmation is open.
 */
export const MessageRetentionEstimateAnswer = Schema.Union([
  MessageRetentionEstimate,
  Schema.TaggedStruct("EstimateUnknown", {}),
]);

export type MessageRetentionEstimateAnswer = typeof MessageRetentionEstimateAnswer.Type;
export type MessageRetentionEstimateAnswerEncoded = typeof MessageRetentionEstimateAnswer.Encoded;
export type MessageRetentionSaveAnswerEncoded = typeof MessageRetentionSaveAnswer.Encoded;
