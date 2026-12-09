import type { ApiFailure } from "./apiClient.ts";
import type { CodeCheck } from "./signIn.ts";

/**
 * The plain, calm sentences screens show for a failed call. One place, so
 * the same failure always reads the same way.
 */

const offlineSentence = "You're offline. Check your connection and try again.";

export const failureSentence = (failure: ApiFailure): string => {
  switch (failure.kind) {
    case "offline":
      return failure.reason === "timeout"
        ? "Zeke took too long to answer. Try again."
        : offlineSentence;
    case "unauthorized":
      return "Your session ended. Sign in again to continue.";
    case "server":
      return "Zeke isn't available right now. Try again in a moment.";
    case "invalid_response":
      return "Zeke answered in a way this app doesn't understand. Update the app and try again.";
    case "code_rejected":
      return failure.reason === "mismatch"
        ? "That sign-in code is for a different sign-in. Start again."
        : "That sign-in code has expired or was already used. Start again.";
    default:
      return refusalSentence(failure);
  }
};

const refusalSentence = (failure: Extract<ApiFailure, { kind: "refused" }>): string => {
  switch (failure.tag) {
    case "InviteNotFound":
      return deadInviteSentence;
    case "InvalidWorkspaceRequest":
      return "That name can't be used for a workspace. Try another.";
    case "WorkspaceActionNotAllowed":
      return failure.message ?? "Your role in this workspace can't do that.";
    case "WorkspaceNotFound":
      return "You're no longer in this workspace.";
    case "ChannelNotFound":
      return "That conversation isn't available any more.";
    case "MemberNotFound":
      return "Someone you picked is no longer in this workspace.";
    default:
      return "Zeke couldn't do that. Try again.";
  }
};

/**
 * The invite page's sentence (`deadInviteSentence` in the server's
 * `inviteCodes.ts`). It says nothing about which: unknown, expired, revoked
 * and used-up codes all read the same.
 */
export const deadInviteSentence =
  "This invite link is not valid any more. Ask the person who sent it for a new one.";

export const codeCheckSentence = (check: Extract<CodeCheck, { ok: false }>): string => {
  switch (check.reason) {
    case "malformed":
      return "That doesn't look like a sign-in code. Copy the whole code from the browser.";
    case "no-pending":
    case "expired":
      return "That sign-in has timed out. Start again with Continue with Google.";
    default:
      return "That code is from a different sign-in. Start again with Continue with Google.";
  }
};

/**
 * The sentence of a failed write about messages (a send, an edit, a
 * reaction, a mark): the refusals only these routes answer, in their own
 * words, and every other failure as `failureSentence` says it.
 */
export const messageFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "MessageNotFound":
      return "That message isn't available any more.";
    case "ReplyNotAllowed":
      return "This message can't have replies.";
    case "ChannelArchived":
      return "This channel is archived, so nothing new can be posted.";
    case "ConversationPersonGone":
      return "This person is no longer in the workspace.";
    case "SlackAccountNeeded":
      return "Connect your Slack account in Zeke on your computer to write here.";
    case "SlackTextTooLong":
      return "This is too long for Slack. Shorten it and try again.";
    case "TooManyReactions":
      return "This message has as many different reactions as it can hold.";
    case "ReactingTooFast":
      return "You're reacting too fast. Try again in a moment.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't take that message. Check it and try again.";
    default:
      return failureSentence(failure);
  }
};
