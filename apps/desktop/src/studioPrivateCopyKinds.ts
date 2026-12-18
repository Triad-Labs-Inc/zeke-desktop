import type { DocKind } from "@zeke/shared/docRules";
import type { StudioDocumentKind } from "@zeke/shared/studioDocumentContracts";

/**
 * What each Space document kind that can be copied into Studio becomes
 * there. The window's "Take a private copy", its confirmation and the main
 * process's save read only this, so a kind joins by adding an entry here
 * and its converter in `main/studio/studioPrivateCopyConverters.ts`.
 * Workbooks and prose docs are copied for now; decks follow.
 */
export interface StudioPrivateCopyKind {
  /** The Studio document kind it becomes. */
  readonly studioKind: StudioDocumentKind;
  /** One of it, in a sentence: "sheet". */
  readonly noun: string;
}

export const studioPrivateCopyKinds: Partial<Record<DocKind, StudioPrivateCopyKind>> = {
  sheets: { studioKind: "sheets", noun: "sheet" },
  doc: { studioKind: "doc", noun: "doc" },
};

/** The private copy kind of a Space document kind, or `undefined` for one Studio cannot hold. */
export const studioPrivateCopyKindOf = (
  kind: string | undefined,
): StudioPrivateCopyKind | undefined =>
  Object.entries(studioPrivateCopyKinds).find(([candidate]) => candidate === kind)?.[1];

/** The window's words while a copy is saved, once it is, and when it is not. */
export const studioPrivateCopyNotices = {
  saving: (noun: string) => `Saving a private copy of this ${noun} to Studio…`,
  saved: (noun: string) =>
    `Saved a private copy to Studio. Only you can see it, and changes to it stay out of this ${noun}.`,
  notCopyable: (noun: string) => `This ${noun} can't be copied into Studio.`,
  studioUnavailable: "Studio isn't open for this workspace, so nothing was copied.",
  failed: "The private copy couldn't be saved. Nothing was added to Studio. Try again in a moment.",
  imagesUnavailable:
    "The images in this document couldn't be downloaded. Nothing was added to Studio. Try again in a moment.",
} as const;
