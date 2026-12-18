import type { DocBlockInput } from "@zeke/db";
import {
  collectDocImageIdsFromYjsUpdate,
  collectDocLinkPreviewUrlsFromYjsUpdate,
  decodeYDocFromUpdate,
  extractDocBlocks,
  inspectYjsUpdate,
  inspectYjsUpdateFormat,
  readProseMirrorDocFromYDoc,
  rewriteDocImageIdsInYjsUpdate,
  stripCommentMarksFromYjsUpdate,
  type YjsUpdateFormat,
} from "@zeke/doc-format";
import {
  collectDeckImageIdsFromYjsUpdate,
  extractDeckBlocks,
  inspectDeckUpdateFormat,
  readDeckFromYDoc,
  rewriteDeckImageIdsInYjsUpdate,
} from "@zeke/doc-format/deck";
import {
  extractWorkbookBlocks,
  inspectWorkbookUpdateFormat,
  readWorkbookFromYDoc,
} from "@zeke/doc-format/workbook";
import { type DocKind, docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type * as Y from "yjs";

/**
 * What the server does with a document's Yjs state, by its kind (`docs.kind`).
 * The room, the projection consumer, a version's copy and a seeded create
 * all pick their steps here, so a kind's format plugs in by filling in its
 * entry and nothing else changes. Every kind syncs as plain Yjs updates.
 *
 * A kind with no format takes any Yjs update at `docStartFormatVersion`,
 * has no reader (its readable copy stays empty while its versions are
 * still kept), no comment anchors and no images.
 */
export interface DocKindFormat {
  /**
   * `null` when `update` is not a Yjs update; else whether it is empty and
   * the lowest stored format that reads it.
   */
  readonly inspectUpdate: (update: Uint8Array) => YjsUpdateFormat | null;
  /**
   * The readable copy's blocks of a whole state, `null` when it does not
   * read. A kind with no reader yet reads every state as no blocks.
   */
  readonly readBlocks: (update: Uint8Array) => ReadonlyArray<DocBlockInput> | null;
  /**
   * Whether the room marks commented text itself (`addCommentMark`), so a
   * comment may name an anchor in the text.
   */
  readonly marksComments: boolean;
  /** Whether a public link shows the doc as a read-only page. */
  readonly hasPublicPage: boolean;
  /** A whole state without its comment anchors, for a copy. Throws on bytes Yjs cannot apply. */
  readonly stripCommentAnchors: (update: Uint8Array) => Uint8Array;
  /** The image ids a whole state names, each once. */
  readonly collectImageIds: (update: Uint8Array) => ReadonlyArray<string>;
  /** A whole state with its image ids replaced by `idMap`'s. */
  readonly rewriteImageIds: (update: Uint8Array, idMap: ReadonlyMap<string, string>) => Uint8Array;
  /** The link preview addresses a whole state names, each once. */
  readonly collectLinkPreviewUrls: (update: Uint8Array) => ReadonlyArray<string>;
}

/** Reads `update` as any Yjs update, at the first stored format. */
export const inspectPlainYjsUpdate = (update: Uint8Array): YjsUpdateFormat | null =>
  inspectYjsUpdate(update, () => docStartFormatVersion);

/**
 * The blocks `read` finds in a whole state, or `null` when the state does
 * not apply or `read` throws.
 */
const readBlocksWith =
  (read: (ydoc: Y.Doc) => ReadonlyArray<DocBlockInput>) =>
  (update: Uint8Array): ReadonlyArray<DocBlockInput> | null => {
    let ydoc: Y.Doc | undefined;
    try {
      ydoc = decodeYDocFromUpdate(update);
      return read(ydoc);
    } catch {
      return null;
    } finally {
      ydoc?.destroy();
    }
  };

const proseFormat: DocKindFormat = {
  inspectUpdate: inspectYjsUpdateFormat,
  readBlocks: readBlocksWith((ydoc) => extractDocBlocks(readProseMirrorDocFromYDoc(ydoc))),
  marksComments: true,
  hasPublicPage: true,
  stripCommentAnchors: stripCommentMarksFromYjsUpdate,
  collectImageIds: collectDocImageIdsFromYjsUpdate,
  rewriteImageIds: rewriteDocImageIdsInYjsUpdate,
  collectLinkPreviewUrls: collectDocLinkPreviewUrlsFromYjsUpdate,
};

const plainUpdateOf = (update: Uint8Array): Uint8Array => {
  if (inspectPlainYjsUpdate(update) === null) {
    throw new Error("Not a Yjs update.");
  }
  return update;
};

/** A kind whose format is not defined yet: plain Yjs, nothing read out of it. */
const formatlessKind: DocKindFormat = {
  inspectUpdate: inspectPlainYjsUpdate,
  readBlocks: () => [],
  marksComments: false,
  hasPublicPage: false,
  stripCommentAnchors: plainUpdateOf,
  collectImageIds: () => [],
  rewriteImageIds: (update) => update,
  collectLinkPreviewUrls: () => [],
};

/** A workbook: plain Yjs in the workbook layout, read for search, no comment anchors or images. */
const workbookFormat: DocKindFormat = {
  ...formatlessKind,
  inspectUpdate: inspectWorkbookUpdateFormat,
  readBlocks: readBlocksWith((ydoc) => extractWorkbookBlocks(readWorkbookFromYDoc(ydoc))),
};

/**
 * A deck: plain Yjs in the deck layout, read for search, with its pictures'
 * doc images; no comment anchors yet.
 */
const deckFormat: DocKindFormat = {
  ...formatlessKind,
  inspectUpdate: inspectDeckUpdateFormat,
  readBlocks: readBlocksWith((ydoc) => extractDeckBlocks(readDeckFromYDoc(ydoc))),
  collectImageIds: collectDeckImageIdsFromYjsUpdate,
  rewriteImageIds: rewriteDeckImageIdsInYjsUpdate,
};

export const docKindFormats: Readonly<Record<DocKind, DocKindFormat>> = {
  doc: proseFormat,
  slides: deckFormat,
  sheets: workbookFormat,
};

/** The steps for `kind` ({@link docKindFormats}). */
export const docKindFormatOf = (kind: DocKind): DocKindFormat => docKindFormats[kind];

/** A whole state as a new doc's copy takes it ({@link readWholeState}). */
export interface WholeState {
  /** The state without its comment anchors. */
  readonly stripped: Uint8Array;
  readonly imageIds: ReadonlyArray<string>;
  readonly previewUrls: ReadonlyArray<string>;
}

/**
 * A whole state of `format`'s kind read for a new doc's copy, or `null`
 * when Yjs cannot apply it or, without its comment anchors, it is over
 * `docMaxEncodedBytes`: the state is re-encoded without them, so its size
 * is not the original's, and a room stores no more.
 */
export const readWholeState = (format: DocKindFormat, update: Uint8Array): WholeState | null => {
  try {
    const stripped = format.stripCommentAnchors(update);
    if (stripped.byteLength > docMaxEncodedBytes) {
      return null;
    }
    return {
      stripped,
      imageIds: format.collectImageIds(update),
      previewUrls: format.collectLinkPreviewUrls(update),
    };
  } catch {
    return null;
  }
};
