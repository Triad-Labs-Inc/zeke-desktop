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
  stripDeckCommentAnchorsFromYjsUpdate,
} from "@zeke/doc-format/deck";
import {
  collectWhiteboardImageIdsFromYjsUpdate,
  extractWhiteboardBlocks,
  inspectWhiteboardUpdateFormat,
  readWhiteboardFromYDoc,
  rebuildWhiteboardYjsUpdate,
  rewriteWhiteboardImageIdsInYjsUpdate,
  stripWhiteboardCommentAnchorsFromYjsUpdate,
} from "@zeke/doc-format/whiteboard";
import {
  extractWorkbookBlocks,
  inspectWorkbookUpdateFormat,
  readWorkbookFromYDoc,
  stripWorkbookCommentAnchorsFromYjsUpdate,
} from "@zeke/doc-format/workbook";
import { type DocKind, docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type * as Y from "yjs";
import {
  boardCommentAnchors,
  cellCommentAnchors,
  type DocKindCommentAnchors,
  slideCommentAnchors,
  textCommentAnchors,
} from "./docCommentAnchors.ts";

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
   * How the room anchors comments itself (`addCommentMark`): the Worker
   * reads a new comment's anchor (`read`, which refuses an anchor of
   * another kind) and the room writes it into its copy in one transaction
   * (`apply`, which returns just that update, or `null` with the copy
   * untouched when it cannot anchor there). `null` for a kind whose
   * comments are on the document as a whole: it takes no anchor.
   */
  readonly commentAnchors: DocKindCommentAnchors | null;
  /** Whether a comment may stand on one of its blocks as a whole (`targetBlockId`: an image). */
  readonly commentsOnBlocks: boolean;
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
  /**
   * A state published into a Space with only what the kind's format has;
   * `null` when it does not read. Throws on bytes Yjs cannot apply.
   */
  readonly onlyKnown: (update: Uint8Array) => Uint8Array | null;
}

/** Reads `update` as any Yjs update, at the first stored format. */
export const inspectPlainYjsUpdate = (update: Uint8Array): YjsUpdateFormat | null =>
  inspectYjsUpdate(update, () => docStartFormatVersion);

/**
 * The blocks `read` finds in a whole state, or `null` when the state does
 * not apply, `read` throws, or `read` says it does not read.
 */
const readBlocksWith =
  (read: (ydoc: Y.Doc) => ReadonlyArray<DocBlockInput> | null) =>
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
  commentAnchors: textCommentAnchors,
  commentsOnBlocks: true,
  hasPublicPage: true,
  stripCommentAnchors: stripCommentMarksFromYjsUpdate,
  collectImageIds: collectDocImageIdsFromYjsUpdate,
  rewriteImageIds: rewriteDocImageIdsInYjsUpdate,
  collectLinkPreviewUrls: collectDocLinkPreviewUrlsFromYjsUpdate,
  onlyKnown: (update) => update,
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
  commentAnchors: null,
  commentsOnBlocks: false,
  hasPublicPage: false,
  stripCommentAnchors: plainUpdateOf,
  collectImageIds: () => [],
  rewriteImageIds: (update) => update,
  collectLinkPreviewUrls: () => [],
  onlyKnown: (update) => update,
};

/**
 * A workbook: plain Yjs in the workbook layout, read for search, no images,
 * and comments anchored on a cell or a range of a sheet
 * (`workbookCommentAnchors.ts` in `@zeke/doc-format`), which a copy leaves out.
 */
const workbookFormat: DocKindFormat = {
  ...formatlessKind,
  inspectUpdate: inspectWorkbookUpdateFormat,
  readBlocks: readBlocksWith((ydoc) => extractWorkbookBlocks(readWorkbookFromYDoc(ydoc))),
  commentAnchors: cellCommentAnchors,
  stripCommentAnchors: stripWorkbookCommentAnchorsFromYjsUpdate,
};

/**
 * A deck: plain Yjs in the deck layout, read for search, with its pictures'
 * doc images, and comments anchored on a slide, an object or a text range
 * (`deckCommentAnchors.ts` in `@zeke/doc-format`), which a copy leaves out.
 */
const deckFormat: DocKindFormat = {
  ...formatlessKind,
  inspectUpdate: inspectDeckUpdateFormat,
  readBlocks: readBlocksWith((ydoc) => extractDeckBlocks(readDeckFromYDoc(ydoc))),
  commentAnchors: slideCommentAnchors,
  stripCommentAnchors: stripDeckCommentAnchorsFromYjsUpdate,
  collectImageIds: collectDeckImageIdsFromYjsUpdate,
  rewriteImageIds: rewriteDeckImageIdsInYjsUpdate,
};

/**
 * A whiteboard: plain Yjs in the whiteboard layout, its items' text read
 * for search, with its pictures' doc images, and comments anchored on an
 * item or a spot (`whiteboardCommentAnchors.ts` in `@zeke/doc-format`),
 * which a copy leaves out. A published one is written afresh: a private
 * copy's cards hold what one person could open, which no Space may get,
 * whatever app sent it.
 */
const whiteboardFormat: DocKindFormat = {
  ...formatlessKind,
  inspectUpdate: inspectWhiteboardUpdateFormat,
  readBlocks: readBlocksWith((ydoc) => extractWhiteboardBlocks(readWhiteboardFromYDoc(ydoc))),
  commentAnchors: boardCommentAnchors,
  stripCommentAnchors: stripWhiteboardCommentAnchorsFromYjsUpdate,
  collectImageIds: collectWhiteboardImageIdsFromYjsUpdate,
  rewriteImageIds: rewriteWhiteboardImageIdsInYjsUpdate,
  onlyKnown: rebuildWhiteboardYjsUpdate,
};

export const docKindFormats: Readonly<Record<DocKind, DocKindFormat>> = {
  doc: proseFormat,
  slides: deckFormat,
  sheets: workbookFormat,
  whiteboard: whiteboardFormat,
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
