import type { DocSessionState } from "@zeke/doc-sync";
import { normalizeDocTitle } from "@zeke/shared/docRules";
import type { EditorConfig, EditorMode, EditorTheme } from "./docEditorBridge.ts";
import { relativeTimeLabel } from "./sidebarModel.ts";
import type { Doc, DocDetails } from "./wire.ts";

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
  const mode: EditorMode =
    role === "view"
      ? "view"
      : role === "edit" && input.state?.canEdit === true
        ? "edit"
        : "comment";
  return {
    mode,
    showComments: role !== "view",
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
  const place =
    doc.sharedChannels.length > 0
      ? doc.sharedChannels.map((channel) => `# ${channel.name}`).join(", ")
      : !doc.isShared
        ? "Private"
        : doc.isOwner
          ? "Shared"
          : `Shared by ${doc.ownerName}`;
  return [place, docEditedLabel(doc.editedAt, now)].filter(Boolean).join(" · ");
};

/**
 * A title as the server stores it (`normalizeDocTitle`): trimmed, and
 * empty allowed (shown as "Untitled"); `undefined` when it is the same,
 * too long, or not storable.
 */
export const renamedTitle = (draft: string, current: string): string | undefined => {
  const next = normalizeDocTitle(draft);
  return next === null || next === current ? undefined : next;
};
