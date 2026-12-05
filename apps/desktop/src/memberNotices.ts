/**
 * Shared plain-language member notices used by both the main process and the
 * renderer (kept Effect-free so the renderer bundle never pulls in Effect).
 */
export const inviteGoneNotice = "That invite is no longer valid.";

export const resendCancelledSuffix =
  " The previous invite was cancelled. Send a new invite to try again.";

export const slackPersonGoneNotice =
  "That person is no longer among the members of the Slack workspace.";
