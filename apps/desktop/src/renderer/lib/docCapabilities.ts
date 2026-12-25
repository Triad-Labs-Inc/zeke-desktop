import type { DocEditorMode } from "@zeke/doc-editor";
import { canCommentWithDocRole } from "@zeke/shared/docRules";
import type { DocEncoded, DocSessionState } from "../../docsIpc.ts";
import { documentPageViewOf } from "./documentPageView.ts";

/**
 * Why edits written here can't reach the doc any more, and are kept to
 * rescue: access ended, it was deleted, the person may only view it now,
 * or (a workbook's, made offline) they do not fit its size limit.
 */
export type RescueWhy = "access-ended" | "deleted" | "read-only" | "too-large";

/** What an open doc lets the person do, and whether it is gone for them. */
export interface DocCapabilities {
  /**
   * What the body allows: the person's role, but only reading while the doc
   * is not open yet, has ended, is in a newer format, or may not take edits
   * (too large, or the room refuses what is unsent).
   */
  readonly bodyMode: DocEditorMode;
  /**
   * Whether the person may comment: their role allows it, whatever the
   * body allows. An editor whose body only reads (doc too large, unsent
   * edits refused, a newer format, still opening) can still comment.
   */
  readonly canComment: boolean;
  /** Whether the title may change: `edit`, a format this app knows, the doc not ended. */
  readonly titleEditable: boolean;
  /**
   * Whether the person may see the doc's older versions: `edit` only, the
   * doc not ended. An older version can hold text removed before the doc
   * was shared, which a viewer or commenter must not see.
   */
  readonly canSeeHistory: boolean;
  /** Who may only read or comment says so in the bar; `null` for an editor. */
  readonly roleChip: "view" | "comment" | null;
  /**
   * The person may only read or comment (or this app cannot edit the
   * doc's format): in a Space they take a private copy where Share goes.
   * Always `roleChip !== null`.
   */
  readonly readOnly: boolean;
  /** The doc is gone for the person with nothing to rescue: the page shows only that. */
  readonly gone: "access-ended" | "deleted" | null;
}

const goneStatusOf = (state: DocSessionState | null) =>
  state !== null && (state.status === "access-ended" || state.status === "deleted")
    ? state.status
    : null;

/** Gone for good from this window: access ended, deleted or closed. */
export const isEnded = (state: DocSessionState | null) =>
  goneStatusOf(state) !== null || state?.status === "closed";

/** Why the doc's unsent edits wait to be rescued, or `null` with nothing to rescue. */
export function rescueWhyOf(state: DocSessionState | null): RescueWhy | null {
  if (state === null || !(state.hasUnsentRescue || state.unsentConflict !== null)) {
    return null;
  }
  return goneStatusOf(state) ?? state.unsentConflict ?? "read-only";
}

/**
 * What an open doc allows, from the room's session `state` (`null` until
 * it opened) and, until then, the role the docs list gives (`listedRole`).
 */
export function docCapabilitiesOf(
  state: DocSessionState | null,
  listedRole: DocEncoded["role"] | undefined,
): DocCapabilities {
  const unsupported = state?.unsupportedFormat === true;
  const ended = isEnded(state);
  const role = state?.role ?? listedRole;
  let bodyMode: DocEditorMode = "view";
  if (state !== null && !unsupported && !ended) {
    bodyMode = state.role === "edit" ? (state.canEdit ? "edit" : "view") : (state.role ?? "view");
  }
  const gone = rescueWhyOf(state) === null ? goneStatusOf(state) : null;
  const roleChip = unsupported ? "view" : role === "view" || role === "comment" ? role : null;
  return {
    bodyMode,
    canComment:
      gone === null && !ended && role !== undefined && role !== null && canCommentWithDocRole(role),
    titleEditable: !ended && !unsupported && role === "edit",
    canSeeHistory: !ended && role === "edit",
    roleChip,
    readOnly: roleChip !== null,
    gone,
  };
}

/**
 * Whether the window's copy is the doc, for a file of it: the server's copy
 * has come, or one kept on this computer is there to read offline. A copy
 * still empty may only not have come yet, and would make a file of nothing.
 */
export const canDownloadDoc = ({
  error,
  state,
  hasContent,
}: {
  readonly error: string | null;
  readonly state: DocSessionState | null;
  readonly hasContent: boolean;
}): boolean =>
  state !== null &&
  !isEnded(state) &&
  !state.unsupportedFormat &&
  documentPageViewOf({ error, state, hasContent, everReady: false }) === "ready";
