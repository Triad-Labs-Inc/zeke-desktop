import { type DocSessionState, docSyncNoticesOf } from "@zeke/doc-sync";
import { type DocKind, docKindNounOf, normalizeDocTitle } from "@zeke/shared/docRules";
import type { EditorConfig, EditorMode, EditorTheme } from "./docEditorBridge.ts";
import { relativeTimeLabel } from "./sidebarModel.ts";
import type { Doc, DocDetails } from "./wire.ts";

const proseSyncNotices = docSyncNoticesOf("doc");

/**
 * What the doc screen shows around the editor, as pure functions of the
 * doc's sync state and what the phone knows of the doc, so Vitest checks
 * them without React Native.
 */

/** Shown in an empty doc while editing. No `/` hint: the phone has no slash menu. */
export const phoneDocPlaceholder = "Start writing…";

/** What the header's pill says (Paper M10, M11, M20); `null` for nothing. */
export type DocStatusPill = "offline" | "view" | "comment" | null;

export const docStatusLabels: Readonly<Record<Exclude<DocStatusPill, null>, string>> = {
  offline: "Offline",
  view: "You can view",
  comment: "You can comment",
};

/**
 * The person's role: the room's word for it, else the docs list's, else
 * `view` until either says, so nothing is editable before it is known.
 */
export const docRoleOf = (
  state: DocSessionState | null,
  doc: Pick<Doc, "role"> | undefined,
): Doc["role"] => state?.role ?? doc?.role ?? "view";

/**
 * How the editor shows the doc now, decided here only: the page shows
 * what this says. It edits only for an editor while the doc takes edits
 * (an editor of a doc that ended, or of a newer format, reads only), and
 * a viewer never sees comments.
 */
export const docEditorConfig = (input: {
  readonly state: DocSessionState | null;
  readonly doc: Pick<Doc, "role" | "title"> | undefined;
  readonly meta: string;
  readonly theme: EditorTheme;
}): EditorConfig => {
  const role = docRoleOf(input.state, input.doc);
  // A doc that ended (access gone, deleted, closed) takes nothing more: no edits, no comments.
  const ended = isEndedState(input.state);
  const mode: EditorMode =
    role === "view" || ended
      ? "view"
      : role === "edit" && input.state?.canEdit === true
        ? "edit"
        : "comment";
  return {
    mode,
    showComments: role !== "view" && !ended,
    theme: input.theme,
    placeholder: phoneDocPlaceholder,
    title: input.doc?.title ?? "",
    meta: input.meta,
  };
};

/**
 * The header's pill: Offline while editing offline (the edits wait on
 * the phone), else what the person may do when they may not edit.
 */
export const docStatusPill = (state: DocSessionState | null, role: Doc["role"]): DocStatusPill => {
  if (isEndedState(state)) {
    return null;
  }
  if (state?.status === "offline") {
    return "offline";
  }
  return role === "view" ? "view" : role === "comment" ? "comment" : null;
};

/** "Edited 2m ago": when the doc's text last changed, and nothing about who. */
export const docEditedLabel = (editedAt: string, now: number): string => {
  const at = Date.parse(editedAt);
  if (Number.isNaN(at)) {
    return "Edited";
  }
  const label = relativeTimeLabel(at, now);
  if (label === "now") {
    return "Edited just now";
  }
  // "5m", "3h", "2d" read as how long ago; an older edit shows its date ("Edited Dec 3").
  return /^\d+[mhd]$/.test(label) ? `Edited ${label} ago` : `Edited ${label}`;
};

/**
 * The quiet line under the title (Paper M2, M3, M10, M11, M20): where the
 * doc is shared, or that it is private, then when it was last edited.
 */
export const docMetaOf = (doc: Doc | DocDetails | undefined, now: number): string => {
  if (doc === undefined) {
    return "";
  }
  return [docPlaceOf(doc), docEditedLabel(doc.editedAt, now)].filter(Boolean).join(" · ");
};

/** Where the doc is shared ("# launch"), or that it is private, as the meta line starts. */
export const docPlaceOf = (doc: Doc | DocDetails): string =>
  doc.sharedChannels.length > 0
    ? doc.sharedChannels.map((channel) => `# ${channel.name}`).join(", ")
    : !doc.isShared
      ? "Private"
      : doc.isOwner
        ? "Shared"
        : `Shared by ${doc.ownerName}`;

/** Where a whiteboard lives, for the line under its title: its Space's name, else nothing. */
export const boardPlaceLabel = (
  doc: Pick<Doc, "spaceId"> | undefined,
  spaces: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): string => spaces.find((space) => space.id === doc?.spaceId)?.name ?? "";

/** "2 here": everyone on a whiteboard, the person among them; `null` while they are alone. */
export const boardHereLabel = (others: ReadonlyArray<unknown>): string | null =>
  others.length === 0 ? null : `${others.length + 1} here`;

/**
 * A title as the server stores it (`normalizeDocTitle`): trimmed, and
 * empty allowed (shown as "Untitled"); `undefined` when it is the same,
 * too long, or not storable.
 */
export const renamedTitle = (draft: string, current: string): string | undefined => {
  const next = normalizeDocTitle(draft);
  return next === null || next === current ? undefined : next;
};

/** Whether the open doc ended here: access gone, deleted, or closed. */
export const isEndedState = (state: DocSessionState | null): boolean =>
  state !== null &&
  (state.status === "access-ended" || state.status === "deleted" || state.status === "closed");

/**
 * The doc is gone for the person (Paper M21): their access ended, or it
 * was deleted. The screen then shows an empty page and the modal, never
 * the doc; `canRescue` offers "Save as a new private doc" for the edits
 * made here that never reached it.
 */
export interface DocGone {
  readonly why: "access-ended" | "deleted";
  readonly canRescue: boolean;
}

export const docGoneOf = (state: DocSessionState | null): DocGone | null =>
  state === null || (state.status !== "access-ended" && state.status !== "deleted")
    ? null
    : { why: state.status, canRescue: state.hasUnsentRescue };

/** The modal's words for a doc gone (Paper M21). */
export const docGoneTitles: Readonly<Record<DocGone["why"], string>> = {
  "access-ended": "You no longer have access to this doc",
  deleted: "This doc was deleted",
};

/** The modal's words for a deck or sheet gone, as {@link docGoneTitles} says them for a doc. */
export const docGoneTitleOf = (why: DocGone["why"], kind: DocKind): string =>
  why === "access-ended"
    ? `You no longer have access to this ${docKindNounOf(kind)}`
    : `This ${docKindNounOf(kind)} was deleted`;

/**
 * A notice at the top of the doc (Paper M22): `problem` in red (the doc
 * too large, an edit too large, a page or open that failed), `quiet` for
 * what only needs saying (sign in again, view only now, a newer format).
 * `rescue` offers to save the unsent edits the room refuses as a copy.
 */
export interface DocNotice {
  readonly tone: "problem" | "quiet";
  readonly text: string;
  readonly rescue: boolean;
}

/** The phone's sentence for a doc past its size limit (Paper M22). */
export const docTooLargeNotice = "This doc is too large to edit";

export const docUnsupportedNotice =
  "This doc uses a newer format than this version of Zeke knows. You can read it; update Zeke to edit it.";

/** The same for a document of `kind`. */
export const docUnsupportedNoticeOf = (kind: DocKind): string =>
  kind === "doc" ? docUnsupportedNotice : docUnsupportedNotice.replace("doc", docKindNounOf(kind));

/**
 * What the top of the doc says now, if anything: edits the room refuses
 * first, with "Save as a copy" (as the desktop's `rescueWhyOf`), then the
 * screen's own problem (it could not open or show the doc, a rename
 * failed), then the sync's. A gone doc says nothing here: its modal says it.
 */
export const docNoticeOf = (
  state: DocSessionState | null,
  screenProblem: string | null,
  kind: DocKind = "doc",
): DocNotice | null => {
  if (docGoneOf(state) !== null) {
    return null;
  }
  const docSyncNotices = kind === "doc" ? proseSyncNotices : docSyncNoticesOf(kind);
  const noun = docKindNounOf(kind);
  const problem = state?.problem ?? null;
  if (state?.unsentConflict === "read-only" && state.unsentCount > 0) {
    // The room refuses what is unsent here: nothing may hide saving it as a copy.
    return { tone: "quiet", text: problem ?? docSyncNotices.readOnly, rescue: true };
  }
  if (screenProblem !== null) {
    return { tone: "problem", text: screenProblem, rescue: false };
  }
  if (problem === docSyncNotices.tooLarge) {
    return {
      tone: "problem",
      text: kind === "doc" ? docTooLargeNotice : `This ${noun} is too large to edit`,
      rescue: false,
    };
  }
  if (problem !== null) {
    const quiet = problem === docSyncNotices.sessionEnded || state?.unsentConflict === "read-only";
    return { tone: quiet ? "quiet" : "problem", text: problem, rescue: false };
  }
  return state?.unsupportedFormat === true
    ? {
        tone: "quiet",
        text: docUnsupportedNoticeOf(kind),
        rescue: false,
      }
    : null;
};

/**
 * Whether the doc's `···` offers Version history (Paper M2, M17, M22):
 * to an editor only, as the desktop's `canSeeHistory`, while online and
 * the doc has not ended (Paper M20 hides it offline).
 */
export const docHistoryAllowed = (
  state: DocSessionState | null,
  doc: Pick<Doc, "role"> | undefined,
): boolean =>
  docRoleOf(state, doc) === "edit" && state?.status !== "offline" && !isEndedState(state);

/** What the doc route knows of a doc's kind: known, gone for the person, still asked, or not readable now. */
export type DocKindState =
  | { readonly status: "known"; readonly kind: DocKind }
  | { readonly status: "gone" }
  | { readonly status: "asking" }
  | { readonly status: "failed"; readonly problem: string };

/**
 * The editor the doc route opens, and the kind `doc_opened` records: none
 * while the kind is asked or unreadable. A doc gone for the person opens
 * the prose screen, which says so whatever the doc was, and records no open.
 */
export const docRouteOf = (
  listedKind: DocKind | undefined,
  asked: DocKindState,
): { readonly editor: DocKind | undefined; readonly opened: DocKind | undefined } => {
  if (listedKind !== undefined) {
    return { editor: listedKind, opened: listedKind };
  }
  if (asked.status === "known") {
    return { editor: asked.kind, opened: asked.kind };
  }
  return { editor: asked.status === "gone" ? "doc" : undefined, opened: undefined };
};
