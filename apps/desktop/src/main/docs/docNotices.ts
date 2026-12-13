import {
  DocActionNotAllowed,
  DocCommentNotFound,
  DocFolderNotFound,
  DocNotFound,
  DocVersionNotFound,
  InvalidWorkspaceRequest,
  NotSignedIn,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { docSyncNotices } from "@zeke/doc-sync";
import { type DocsCallFailure, ServerUnreachable } from "../ServerApi.ts";
import { refusalSentence } from "../serverRefusals.ts";

/**
 * What people read when something about docs goes wrong. No ids, codes or
 * jargon. An open doc's sync notices come from `@zeke/doc-sync`.
 */
export const docNotices = {
  ...docSyncNotices,
  notLoaded: "Zeke could not load your docs.",
  signedOut: "Sign in again to continue.",
  unreachable: "Zeke could not reach the server. Try again in a moment.",
  docGone: "This doc is not available any more.",
  folderGone: "This folder is not available any more.",
  notAllowed: "You can't do that with this doc.",
  workspaceNotAllowed: "You can't do that in this workspace.",
  workspaceGone: "This workspace is not available any more.",
  invalid: "That didn't work. Check what you entered and try again.",
  badTitle: "A title can be at most 200 characters.",
  badFolderName: "A folder name needs 1 to 100 characters.",
  failed: "That didn't work. Try again in a moment.",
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
  publicLinksOff: "Public links are turned off for this workspace.",
  publicLinkGone: "This doc's public link is already off.",
  publicLinksNotLoaded: "Zeke could not load the public links.",
} as const;

/** The sentence for a failed docs call; `fallback` for one with no sentence of its own. */
export const docsNoticeOf = (
  failure: DocsCallFailure,
  fallback: string = docNotices.failed,
): string => {
  if (failure instanceof NotSignedIn) {
    return docNotices.signedOut;
  }
  if (failure instanceof ServerUnreachable) {
    return docNotices.unreachable;
  }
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
  if (failure instanceof PublicDocLinksDisabled) {
    return docNotices.publicLinksOff;
  }
  if (failure instanceof PublicDocLinkNotFound) {
    return docNotices.publicLinkGone;
  }
  if (failure instanceof DocActionNotAllowed) {
    return docNotices.notAllowed;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return refusalSentence(failure) ?? docNotices.workspaceNotAllowed;
  }
  if (failure instanceof WorkspaceNotFound) {
    return docNotices.workspaceGone;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return docNotices.invalid;
  }
  return fallback;
};
