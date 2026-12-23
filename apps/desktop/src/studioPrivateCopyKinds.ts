import type { DocKind } from "@zeke/shared/docRules";
import type { StudioDocumentKind } from "@zeke/shared/studioDocumentContracts";

/**
 * What each Space document kind that can be copied into Studio becomes
 * there. The window's "Take a private copy", its confirmation and the main
 * process's save read only this, so a kind joins by adding an entry here
 * and its converter in `main/studio/studioPrivateCopyConverters.ts`.
 */
export interface StudioPrivateCopyKind {
  /** The Studio document kind it becomes. */
  readonly studioKind: StudioDocumentKind;
  /** One of it, in a sentence: "sheet". */
  readonly noun: string;
  /** What the copy holds, in the confirmation's words (board E30). */
  readonly copied: string;
  /**
   * The same with the number of its parts, where E30 counts them ("All 12
   * slides, …"), for a page that knows it.
   */
  readonly copiedCount?: (count: number) => string;
  /** Whether Studio's agents can edit it there, which the confirmation then says. */
  readonly agentsCanEdit: boolean;
  /** One more sentence on what that means, for a kind whose copy keeps content of other documents. */
  readonly agentsNote?: string;
}

export const studioPrivateCopyKinds: Partial<Record<DocKind, StudioPrivateCopyKind>> = {
  sheets: {
    studioKind: "sheets",
    noun: "sheet",
    copied: "All sheets, formulas, formatting and charts",
    agentsCanEdit: true,
  },
  // Agents cannot edit a prose doc in Studio yet, so its confirmation never says they can.
  doc: {
    studioKind: "doc",
    noun: "doc",
    copied: "Document text, formatting and images",
    agentsCanEdit: false,
  },
  slides: {
    studioKind: "slides",
    noun: "deck",
    copied: "All slides, speaker notes and pictures",
    copiedCount: (count) =>
      count === 1
        ? "The slide, its speaker notes and pictures"
        : `All ${count} slides, speaker notes and pictures`,
    agentsCanEdit: true,
  },
  whiteboard: {
    studioKind: "whiteboard",
    noun: "whiteboard",
    copied: "Everything on the board, pictures too",
    agentsCanEdit: true,
    agentsNote:
      "An agent you ask reads what the copy keeps, its cards too, and that goes to the agent's provider.",
  },
};

/** The private copy kind of a Space document kind, or `undefined` for one Studio cannot hold. */
export const studioPrivateCopyKindOf = (
  kind: string | undefined,
): StudioPrivateCopyKind | undefined =>
  Object.entries(studioPrivateCopyKinds).find(([candidate]) => candidate === kind)?.[1];

/** The name a copy starts with in the confirmation: "Q4 review (my copy)". */
export const studioPrivateCopyDefaultName = (title: string) =>
  `${title.trim() === "" ? "Untitled" : title.trim()} (my copy)`;

/** The window's words while a copy is saved, once it is, and when it is not. */
export const studioPrivateCopyNotices = {
  saving: "Saving a copy to Studio…",
  saved: "Copy saved to Studio",
  failedTitle: "Couldn't copy to Studio",
  tryAgain: "Check your connection and try again.",
  notCopyable: (noun: string) => `This ${noun} can't be copied into Studio.`,
  studioUnavailable: "Studio isn't open for this workspace, so nothing was copied.",
  failed: "The private copy couldn't be saved. Nothing was added to Studio. Try again in a moment.",
  imagesUnavailable:
    "The images in this document couldn't be downloaded. Nothing was added to Studio. Try again in a moment.",
} as const;
