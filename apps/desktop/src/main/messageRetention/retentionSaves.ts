import type { MessageRetentionSaveAnswer } from "@zeke/shared";

/**
 * What a change of "Keep messages" answers (`Workspaces` and `Channels`
 * alike): saved, or not saved with the notice's sentence that change left
 * (`null` when it left none, as for a bad request or a conversation).
 * `messageRetentionIpc.ts` hands it to the confirmation that asked.
 */
export const retentionSaved: MessageRetentionSaveAnswer = {
  _tag: "MessageRetentionSaveAnswer",
  saved: true,
  problem: null,
};

/** Not saved, with the notice's sentence the change left, if any. */
export const retentionNotSaved = (problem: string | null): MessageRetentionSaveAnswer => ({
  _tag: "MessageRetentionSaveAnswer",
  saved: false,
  problem,
});
