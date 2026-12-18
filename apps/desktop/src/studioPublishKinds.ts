import type { DocKind } from "@zeke/shared/docRules";
import type { StudioDocumentKind } from "@zeke/shared/studioDocumentContracts";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";

/**
 * What each Studio kind that can be published into a Space says and
 * becomes there. The publish dialog, its progress and retries, and the
 * main process's publish read only this, so a kind joins by adding an
 * entry here and its seed in `main/studio/studioPublishSeeds.ts`. Only
 * workbooks publish for now; decks and prose docs follow.
 */
export interface StudioPublishKind {
  /** The Space document kind it becomes. */
  readonly docKind: DocKind;
  /** One of it, in a sentence: "sheet". */
  readonly noun: string;
  /** What the copy holds, as a list. */
  readonly included: ReadonlyArray<string>;
  /** What never leaves this computer, as a list. */
  readonly neverIncluded: ReadonlyArray<string>;
}

const neverIncluded = [
  "Chats and prompts",
  "Other files in your library",
  "Version history",
  "This file's place in Studio",
] as const;

export const studioPublishKinds: Partial<Record<StudioDocumentKind, StudioPublishKind>> = {
  sheets: {
    docKind: "sheets",
    noun: "sheet",
    included: ["Sheets, inputs and formulas", "Formatting", "Charts"],
    neverIncluded: ["The original imported file", "Calculated values", ...neverIncluded],
  },
};

/** The publish kind of a Studio document kind, or `undefined` for one that cannot be published. */
export const studioPublishKindOf = (kind: string | undefined): StudioPublishKind | undefined =>
  Object.entries(studioPublishKinds).find(([candidate]) => candidate === kind)?.[1];

/** The size limit, in the words the server uses. */
export const studioPublishMaxMegabytes = docMaxEncodedBytes / 1_000_000;

/** Why a document over the size limit is refused, before anything is sent. */
export const studioPublishTooLargeMessage = (noun: string) =>
  `This ${noun} is too large to publish: its saved state is over ${studioPublishMaxMegabytes} MB, the most one shared document can hold. Make it smaller and try again.`;

/** The name a copy starts with: the file's, without Studio's own extension (`Q3 plan.sheets.json`). */
export const studioPublishDefaultTitle = (displayName: string) =>
  displayName.replace(/\.(sheets|slides)\.json$/i, "").trim();
