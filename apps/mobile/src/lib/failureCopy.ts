import { emailInviteTryLaterMessage } from "@zeke/shared/inviteEmails";
import { maxOpenUploads } from "@zeke/shared/messageFileRules";
import {
  messageNotPinnableRefusal,
  pinJoinFirstRefusal,
  pinLimitRefusal,
} from "@zeke/shared/pinRules";
import { savedItemNotFoundRefusal } from "@zeke/shared/savedItemRules";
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
      return "Connect your Slack account in More › Zeke Sync to write here.";
    case "SlackTextTooLong":
      return "This is too long for Slack. Shorten it and try again.";
    case "TooManyReactions":
      return "This message has as many different reactions as it can hold.";
    case "ReactingTooFast":
      return "You're reacting too fast. Try again in a moment.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't take that message. Check it and try again.";
    case "FileNotFound":
      return "A file in this message isn't available any more. Discard it and attach the file again.";
    case "FileNotReady":
      return "A file in this message hasn't finished uploading. Try again.";
    default:
      return failureSentence(failure);
  }
};

/**
 * The sentence of a failed pin or unpin: the channel's pin limit, an entry
 * that is no message, someone who must join first, an archived channel, in
 * the shared refusals' words.
 */
export const pinFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "PinLimitReached":
      return pinLimitRefusal;
    case "MessageNotPinnable":
      return messageNotPinnableRefusal;
    case "WorkspaceActionNotAllowed":
      return failure.message ?? pinJoinFirstRefusal;
    case "ChannelArchived":
      return "This channel is archived, so its pins can't change.";
    default:
      return messageFailureSentence(failure);
  }
};

/**
 * The sentence of a failed save, unsave or change of a saved item: an item
 * no longer in the person's list, a message gone, or a reminder time the
 * server would not take.
 */
export const savedFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "SavedItemNotFound":
      return savedItemNotFoundRefusal;
    case "MessageNotFound":
      return "That message isn't available any more.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't take that reminder time. Pick another one.";
    default:
      return failureSentence(failure);
  }
};

/**
 * The words of `FileTypeBlocked` (`fileTypeBlockedSentence` in
 * `MessageFiles.ts`, which brings Effect): the desktop app shows the same.
 */
export const fileTypeBlockedSentence = "Programs can't be sent.";

/** An attachment's problem when the workspace's storage is full. */
export const storageFullSentence = "This workspace's file storage is full.";

/** What a failed upload says on its chip, in the desktop tray's words where it has them. */
export const uploadFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind === "offline") {
    return "Upload paused. You're offline.";
  }
  if (failure.kind !== "refused") {
    return failure.kind === "unauthorized" ? failureSentence(failure) : "Upload failed.";
  }
  switch (failure.tag) {
    case "FileTypeBlocked":
      return fileTypeBlockedSentence;
    case "TooManyUploads":
      return "You're adding files too fast. Try again in a moment.";
    case "TooManyOpenUploads":
      return `You have ${String(maxOpenUploads)} files waiting to be sent. Send or remove some, then try again.`;
    case "StoragePoolFull":
      return storageFullSentence;
    case "WorkspaceActionNotAllowed":
    case "ChannelArchived":
    case "ConversationPersonGone":
      return "You can't add files here.";
    case "ChannelNotFound":
    case "WorkspaceNotFound":
      return failureSentence(failure);
    default:
      return "Upload failed.";
  }
};

/**
 * The sentence of a failed channel action (create, rename, description,
 * archive, leave, add or remove someone): the refusals only these routes
 * answer, in the desktop app's words where it has them.
 */
export const channelFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "ChannelNameTaken":
      return "Another channel has this name.";
    case "ChannelNotFound":
      return "That channel isn't available any more.";
    case "ChannelArchived":
      return "This channel is archived.";
    case "MemberNotFound":
      return "That person isn't in this workspace or channel any more.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't take that. Check the name and description, then try again.";
    default:
      return failureSentence(failure);
  }
};

/** The sentence of a failed invite action (create, email, resend, regenerate, revoke). */
export const inviteFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "InviteNotFound":
      return "That invite isn't live any more.";
    case "EmailInvitesDisabled":
      return "Email invites are not set up on this server.";
    case "TooManyEmailInvites":
      return emailInviteTryLaterMessage;
    case "EmailInviteSendFailed":
      return "Zeke couldn't send that email. Try again later.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't take that. Check the addresses and the end date, then try again.";
    default:
      return failureSentence(failure);
  }
};

/**
 * The sentence of a failed Zeke Sync action (connecting, disconnecting, DM
 * sync, linking, unlinking, reading from Slack again), in the server's
 * words where they help the person.
 */
export const slackFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "SlackNotSetUp":
      return "Slack is not set up on this server.";
    case "SlackNotConnected":
      return "Slack is not connected to this workspace yet.";
    case "SlackTooManyAttempts":
      return "You have Slack connections waiting to finish. Finish one, or wait ten minutes and try again.";
    case "SlackConnectNotFound":
      return "That Slack connection expired or was already used. Connect again.";
    case "SlackTeamTaken":
      return "That Slack workspace is connected to another Zeke workspace.";
    case "SlackAlreadyConnected":
      return "This workspace is connected to another Slack workspace.";
    case "SlackOtherTeam":
      return "That Slack account is in another Slack workspace than the one connected here. Connect with an account of that workspace.";
    case "SlackDmSyncDisabled":
      return "An admin turned off direct message sync for this workspace.";
    case "SlackAccountNeeded":
      return "Connect your Slack account first.";
    case "SlackDmScopesMissing":
      return "Zeke needs one more permission from Slack to read your direct messages.";
    case "SlackDmSyncRemoving":
      return "Your earlier copies are still being removed. Try again once that finishes.";
    case "SlackChannelNotFound":
      return "That Slack channel isn't available to link.";
    case "SlackLinkTaken":
      return "That channel is linked already. Turn that link off first.";
    case "SlackLinkNotPrivate":
      return "A private Slack channel can only be linked to a private channel.";
    case "SlackLinkNotPublic":
      return "A public Slack channel can only be linked to a public channel here.";
    case "SlackLinkNotFound":
      return "That link was already turned off.";
    case "ChannelNotFound":
      return "That channel isn't available any more.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't take that. Try again.";
    default:
      return failureSentence(failure);
  }
};

/**
 * The sentence of a failed workspace setting (link previews, "Keep
 * messages", storage, leaving): a refused body reads as a plain retry, not
 * as a bad workspace name, which only renaming can send.
 */
export const settingsFailureSentence = (failure: ApiFailure): string =>
  failure.kind === "refused" && failure.tag === "InvalidWorkspaceRequest"
    ? "Zeke couldn't save that. Try again."
    : failureSentence(failure);

/**
 * The sentence of a failed change to a member (their role, a guest's end
 * date, removing them). The server refuses an end date that is not in the
 * future, or for someone who is no longer a guest, as a bad request.
 */
export const memberFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "MemberNotFound":
      return "That person is no longer in this workspace.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't save that. Pick a day after today, for someone who is still a guest.";
    default:
      return failureSentence(failure);
  }
};

/** Something is not where the phone's list had it (as the desktop says it). */
export const listChanged = "The list changed in the meantime. Try again.";

/** The sentence of a failed doc action (renaming, moving, a folder, reading its details). */
export const docFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "DocNotFound":
      return "This doc isn't available any more.";
    case "DocActionNotAllowed":
      return failure.message ?? "Your access to this doc can't do that.";
    case "DocPlaceChanged":
      return listChanged;
    case "DocFolderNotFound":
      return "That folder isn't there any more.";
    case "PublicDocLinksDisabled":
      return "Public links are turned off for this workspace.";
    case "InvalidWorkspaceRequest":
      // A title or folder name the server would not store: never the workspace-name copy.
      return "That didn't work. Check what you entered and try again.";
    default:
      return failureSentence(failure);
  }
};

/** The sentence of a failed Space action (making, renaming, leaving one, or a doc in it). */
export const spaceFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "SpaceNotFound":
      return "This Space isn't available any more.";
    case "SpaceActionNotAllowed":
      return "Your role in this Space can't do that.";
    case "SpaceLastEditor":
      return "A Space needs at least one person who can edit it.";
    case "SpaceFolderNotFound":
      return "That folder isn't there any more.";
    case "SpaceMemberNotAddable":
      return "That person can't be added to this Space.";
    case "InvalidWorkspaceRequest":
      return "That didn't work. Check what you entered and try again.";
    default:
      return docFailureSentence(failure);
  }
};

/**
 * The sentence of a failed share (adding a person or channel, or changing
 * their role): a bad request there is a target the server will not take,
 * never something typed.
 */
export const docShareFailureSentence = (failure: ApiFailure): string =>
  failure.kind === "refused" && failure.tag === "InvalidWorkspaceRequest"
    ? "This doc cannot be shared with that person or channel."
    : docFailureSentence(failure);

/**
 * The sentence of a failed comment action (reading the comments,
 * commenting, replying, resolving): a comment gone, or a role that no
 * longer comments, said plainly.
 */
export const docCommentFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "DocCommentNotFound":
      return "That comment isn't there any more.";
    case "DocActionNotAllowed":
      return "You can't comment on this doc any more.";
    case "InvalidWorkspaceRequest":
      return "Zeke couldn't send that comment. Check it and try again.";
    default:
      return docFailureSentence(failure);
  }
};

/** The sentence of a failed look at, or Undo of, what an agent changed in a Space's doc. */
export const docAgentRunFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "DocAgentRunNotFound":
      return "These changes can no longer be undone.";
    case "DocAgentChangeTooLarge":
      return "This doc has no room for what was there before. Delete something first.";
    case "DocActionNotAllowed":
      return "You can't edit this doc any more.";
    default:
      return docFailureSentence(failure);
  }
};

/**
 * The sentence of a failed Version history call (the list, a version,
 * opening one as a new doc): a version gone, or a role that no longer
 * edits, said plainly.
 */
export const docVersionFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "DocVersionNotFound":
      return "That version isn't there any more.";
    case "DocActionNotAllowed":
      return "Only people who can edit this doc see its history.";
    default:
      return docFailureSentence(failure);
  }
};

/**
 * The sentence of a failed change to the workspace's public links
 * (Settings, Docs): a link already off, or a role that no longer runs
 * the workspace.
 */
export const publicLinksFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failureSentence(failure);
  }
  switch (failure.tag) {
    case "PublicDocLinkNotFound":
      return "That public link is already off.";
    case "WorkspaceActionNotAllowed":
      return "Only owners and admins can change public links.";
    default:
      return settingsFailureSentence(failure);
  }
};

/**
 * The sentence of a failed doc image upload: a full storage pool, a role
 * that no longer edits, or an image the server refused, said plainly.
 */
export const docImageUploadFailureSentence = (failure: ApiFailure): string => {
  if (failure.kind !== "refused") {
    return failure.kind === "offline" && failure.reason === "network"
      ? "You're offline. The image can be added once you're back online."
      : failure.kind === "unauthorized"
        ? failureSentence(failure)
        : "The image didn't upload. Try again.";
  }
  switch (failure.tag) {
    case "StoragePoolFull":
      return storageFullSentence;
    case "DocActionNotAllowed":
      return "You can't add images to this doc.";
    case "InvalidWorkspaceRequest":
      return "This image can't go in a doc. Try a PNG, JPEG, GIF or WebP image under 25 MB.";
    default:
      return docFailureSentence(failure);
  }
};
