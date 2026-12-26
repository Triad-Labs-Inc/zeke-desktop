import type { DocKind } from "@zeke/shared/docRules";
import {
  defaultExtensionForDocumentKind,
  type StudioDocumentKind,
  studioDocumentKinds,
} from "@zeke/shared/studioDocumentContracts";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";

/**
 * What each Studio kind that can be published into a Space says and
 * becomes there. The publish dialog, its progress and retries, and the
 * main process's publish read only this, so a kind joins by adding an
 * entry here and its seed in `main/studio/studioPublishSeeds.ts`.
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
  /** What else to know before publishing this one, a sentence each. */
  readonly notes?: ReadonlyArray<string>;
}

/** What never leaves this computer, in the publish dialog's words (board E29). */
const neverIncludedFor = (noun: string) => [
  "This thread and your prompts",
  "Other files in your library",
  `The ${noun}'s version history`,
];

export const studioPublishKinds: Partial<Record<StudioDocumentKind, StudioPublishKind>> = {
  sheets: {
    docKind: "sheets",
    noun: "sheet",
    included: ["Sheets, inputs and formulas", "Formatting", "Charts"],
    neverIncluded: neverIncludedFor("sheet"),
  },
  slides: {
    docKind: "slides",
    noun: "deck",
    included: [
      "All slides and speaker notes",
      "The pictures the slides use",
      "Chart data inside the slides",
    ],
    neverIncluded: neverIncludedFor("deck"),
  },
  doc: {
    docKind: "doc",
    noun: "doc",
    included: ["Document text and formatting", "Images"],
    neverIncluded: neverIncludedFor("doc"),
  },
  whiteboard: {
    docKind: "whiteboard",
    noun: "whiteboard",
    included: ["Everything on the board", "The pictures it shows"],
    neverIncluded: neverIncludedFor("whiteboard"),
  },
};

/** The kind name of a Markdown file here. It is no Studio document: publishing makes a doc of it. */
export const studioMarkdownKind = "markdown";

/** Whether Studio shows and publishes this library file as the doc its Markdown makes. */
export const isStudioMarkdownFile = (file: {
  readonly relativePath: string;
  readonly displayName: string;
}): boolean =>
  studioFileKindForPath(file.relativePath) === "markdown" ||
  studioFileKindForPath(file.displayName) === "markdown";

const markdownPublishKind: StudioPublishKind = {
  docKind: "doc",
  noun: "doc",
  included: ["Text and formatting", "Tables", "Links to web pages"],
  neverIncluded: neverIncludedFor("doc"),
};

/** A Markdown file's name without its extension: the title of one that opens with none. */
export const studioMarkdownNameOf = (displayName: string): string =>
  displayName.replace(/\.(?:md|markdown)$/i, "");

/** What a Markdown file holds that its copy in a Space, or the doc Edit makes, will not: a sentence each. */
export const studioMarkdownNotes = (
  leftOut: {
    readonly pictures: number;
    readonly links: boolean;
    readonly tables: boolean;
  },
  made: "copy" | "doc",
): ReadonlyArray<string> => [
  ...(leftOut.pictures > 0
    ? [
        `Pictures aren't copied. The ${made} shows each one's description, linked when it's on the web.`,
      ]
    : []),
  ...(leftOut.links
    ? ["Links to anything but a web page or an email address become plain text."]
    : []),
  ...(leftOut.tables ? ["A table too large for a doc is shown as plain text."] : []),
];

/** The publish kind of a Studio document or Markdown file, or `undefined` for what cannot be published. */
export const studioPublishKindOf = (kind: string | undefined): StudioPublishKind | undefined =>
  kind === studioMarkdownKind
    ? markdownPublishKind
    : Object.entries(studioPublishKinds).find(([candidate]) => candidate === kind)?.[1];

/** The size limit, in the words the server uses. */
export const studioPublishMaxMegabytes = docMaxEncodedBytes / 1_000_000;

/** Why a document over the size limit is refused, before anything is sent. */
export const studioPublishTooLargeMessage = (noun: string) =>
  `This ${noun} is too large to publish: its saved state is over ${studioPublishMaxMegabytes} MB, the most one shared document can hold. Make it smaller and try again.`;

/** Studio's own file extensions (`.sheets.json`), one per document kind. */
const studioExtensions: ReadonlyArray<string> = studioDocumentKinds.map((kind) =>
  defaultExtensionForDocumentKind(kind).toLowerCase(),
);

/**
 * A Studio file's name without Studio's own extension (`Q3 plan.sheets.json`):
 * the name a published copy starts with, and a private copy's shown name.
 */
export const studioNameWithoutExtension = (displayName: string): string => {
  const lower = displayName.toLowerCase();
  const extension = studioExtensions.find((candidate) => lower.endsWith(candidate));
  const stem = extension === undefined ? displayName : displayName.slice(0, -extension.length);
  return stem.trim();
};

/**
 * The window's words for how a publish ended when it did not finish. Where
 * the server may already have the copy (`unreachable`, `cancelled`), they
 * never say nothing was published: the next publish of the file into that
 * Space reuses its request id, so it finds that copy instead of a second.
 */
export const studioPublishNotices = {
  notPublishable: "This file can't be published to a Space.",
  markdownTooLong:
    "This file is too long or too complex to publish as a doc. Split it into smaller files and try again.",
  changed:
    "This file changed after you opened this window, so the new version wasn't sent. Go back, check it and publish again.",
  docChanged:
    "This doc changed after you opened this window, so nothing was sent. Go back, check it and publish again.",
  studioUnavailable: "Studio isn't open for this workspace, so nothing was published.",
  spaceGone: "This Space is not available any more. Nothing was published.",
  copyDeleted: "The earlier copy was deleted from the Space. Publish again to create a new one.",
  notAllowed: "You can no longer edit this Space, so nothing was published to it.",
  refused: "The Space could not take this copy. Nothing was published.",
  imageUnavailable:
    "An image in this file couldn't be read, or isn't a PNG, JPEG, GIF or WebP a Space can show. Nothing was published.",
  storageFull: "This workspace's file storage is full, so nothing was published.",
  failed: "Publishing didn't work. Try again in a moment.",
  unreachable:
    "Could not reach the server. Your copy may already be in the Space. Try again to check without making a duplicate.",
  cancelled:
    "Publishing stopped. If the server already received it, publishing again checks without making a duplicate.",
} as const;
