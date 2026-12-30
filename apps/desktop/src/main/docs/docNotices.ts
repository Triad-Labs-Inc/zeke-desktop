import {
  DocActionNotAllowed,
  DocAgentChangeTooLarge,
  DocAgentRunNotFound,
  DocCommentNotFound,
  DocFolderNotFound,
  DocNotFound,
  DocPlaceChanged,
  DocVersionNotFound,
  InvalidWorkspaceRequest,
  NotSignedIn,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  SpaceActionNotAllowed,
  SpaceFolderNotFound,
  SpaceLastEditor,
  SpaceMemberNotAddable,
  SpaceNotFound,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { docSyncNoticesOf } from "@zeke/doc-sync";
import { docAgentUndoWaitsWords } from "@zeke/shared/docAgentRunWords";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import { type DocsCallFailure, ServerUnreachable, type SpacesCallFailure } from "../ServerApi.ts";
import { refusalSentence } from "../serverRefusals.ts";

/**
 * What people read when a docs or Spaces call fails for a reason both
 * share. No ids, codes or jargon.
 */
export const callNotices = {
  signedOut: "Sign in again to continue.",
  unreachable: "Zeke could not reach the server. Try again in a moment.",
  spaceGone: "This Space is not available any more.",
  spaceNotAllowed: "Your role in this Space does not allow this.",
  folderGone: "This folder is not available any more.",
  badFolderName: "A folder name needs 1 to 100 characters.",
  placeChanged: "The list changed in the meantime. Try again.",
  lastEditor: "A Space needs at least one person who can edit it.",
  memberNotAddable: "This person cannot be added to this Space.",
  workspaceNotAllowed: "You can't do that in this workspace.",
  workspaceGone: "This workspace is not available any more.",
  invalid: "That didn't work. Check what you entered and try again.",
  failed: "That didn't work. Try again in a moment.",
} as const;

/**
 * The sentence for a failure any docs or Spaces call may answer, or
 * `undefined` for one each says its own way.
 */
export const callFailureSentence = (
  failure: DocsCallFailure | SpacesCallFailure,
): string | undefined => {
  if (failure instanceof NotSignedIn) {
    return callNotices.signedOut;
  }
  if (failure instanceof ServerUnreachable) {
    return callNotices.unreachable;
  }
  if (failure instanceof SpaceNotFound) {
    return callNotices.spaceGone;
  }
  if (failure instanceof SpaceActionNotAllowed) {
    return callNotices.spaceNotAllowed;
  }
  if (failure instanceof SpaceFolderNotFound) {
    return callNotices.folderGone;
  }
  if (failure instanceof DocPlaceChanged) {
    return callNotices.placeChanged;
  }
  if (failure instanceof SpaceLastEditor) {
    return callNotices.lastEditor;
  }
  if (failure instanceof SpaceMemberNotAddable) {
    return callNotices.memberNotAddable;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return refusalSentence(failure) ?? callNotices.workspaceNotAllowed;
  }
  if (failure instanceof WorkspaceNotFound) {
    return callNotices.workspaceGone;
  }
  return undefined;
};

/**
 * What people read when something about docs goes wrong. No ids, codes or
 * jargon. An open doc's sync notices come from `@zeke/doc-sync`.
 */
export const docNotices = {
  ...docSyncNoticesOf("doc"),
  ...callNotices,
  notLoaded: "Zeke could not load your docs.",
  docGone: "This doc is not available any more.",
  notAllowed: "You can't do that with this doc.",
  badTitle: `A title can be at most ${docTitleMaxLength} characters.`,
  noServer: "This app has no server to save docs to.",
  nothingToSave: "There are no unsaved edits to save.",
  stillEditable: "You can still edit this doc, so your edits are saved to it.",
  commentsNotLoaded: "Zeke could not load the comments.",
  commentGone: "This comment is not available any more.",
  badComment: "A comment needs 1 to 4,000 characters.",
  versionsNotLoaded: "Zeke could not load this doc's history.",
  versionNotLoaded: "Zeke could not open this version.",
  versionGone: "This version is not available any more.",
  versionCopyFailed: "Zeke could not open this version as a new doc. Try again in a moment.",
  agentRunsNotLoaded: "Zeke could not load what agents changed.",
  agentRunGone: "These changes can no longer be undone.",
  agentUndoFailed: "Zeke could not undo these changes. Try again in a moment.",
  agentUndoWaits: docAgentUndoWaitsWords,
  noRoomToUndo: "This doc has no room for what was there before. Delete something first.",
  publicLinksOff: "Public links are turned off for this workspace.",
  publicLinkGone: "This doc's public link is already off.",
  publicLinksNotLoaded: "Zeke could not load the public links.",
} as const;

/** The sentence for a failed docs call; `fallback` for one with no sentence of its own. */
export const docsNoticeOf = (
  failure: DocsCallFailure | SpacesCallFailure,
  fallback: string = docNotices.failed,
): string => {
  if (failure instanceof DocNotFound) {
    return docNotices.docGone;
  }
  if (failure instanceof DocFolderNotFound) {
    return docNotices.folderGone;
  }
  if (failure instanceof DocCommentNotFound) {
    return docNotices.commentGone;
  }
  if (failure instanceof DocVersionNotFound) {
    return docNotices.versionGone;
  }
  if (failure instanceof DocAgentRunNotFound) {
    return docNotices.agentRunGone;
  }
  if (failure instanceof DocAgentChangeTooLarge) {
    return docNotices.noRoomToUndo;
  }
  if (failure instanceof PublicDocLinksDisabled) {
    return docNotices.publicLinksOff;
  }
  if (failure instanceof PublicDocLinkNotFound) {
    return docNotices.publicLinkGone;
  }
  if (failure instanceof DocActionNotAllowed) {
    return docNotices.notAllowed;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return docNotices.invalid;
  }
  return callFailureSentence(failure) ?? fallback;
};
