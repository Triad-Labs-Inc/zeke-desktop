import type { DocBlockInput } from "@zeke/db";
import {
  collectDocImageIdsFromYjsUpdate,
  collectDocLinkPreviewUrlsFromYjsUpdate,
  decodeYDocFromUpdate,
  extractDocBlocks,
  inspectYjsUpdateFormat,
  readProseMirrorDocFromYDoc,
  rewriteDocImageIdsInYjsUpdate,
  stripCommentMarksFromYjsUpdate,
} from "@zeke/doc-format";
import { type DocKind, docStartFormatVersion } from "@zeke/shared/docRules";
import * as Y from "yjs";

/**
 * What the server does with a document's Yjs state, by its kind (`docs.kind`).
 * The room, the projection consumer, a version's copy and a seeded create
 * all pick their steps here, so a kind's format plugs in by filling in its
 * entry and nothing else changes. Every kind syncs as plain Yjs updates.
 *
 * A kind with no format yet (a deck, a workbook) takes any Yjs update at
 * `docStartFormatVersion`, has no reader (its readable copy stays empty
 * while its versions are still kept), no comment anchors and no images.
 */
export interface DocKindFormat {
  /**
   * `null` when `update` is not a Yjs update; else whether it is empty and
   * the lowest stored format that reads it.
   */
  readonly inspectUpdate: (
    update: Uint8Array,
  ) => { readonly empty: boolean; readonly requiredFormatVersion: number } | null;
  /**
   * The readable copy's blocks of a whole state, `null` when it does not
   * read; `undefined` for a kind with no reader yet.
   */
  readonly readBlocks: ((update: Uint8Array) => ReadonlyArray<DocBlockInput> | null) | undefined;
  /** Whether the room marks commented text itself (`addCommentMark`). */
  readonly marksComments: boolean;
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
export const inspectPlainYjsUpdate = (
  update: Uint8Array,
): { readonly empty: boolean; readonly requiredFormatVersion: number } | null => {
  try {
    const decoded = Y.decodeUpdate(update);
    return {
      empty: decoded.structs.length === 0 && decoded.ds.clients.size === 0,
      requiredFormatVersion: docStartFormatVersion,
    };
  } catch {
    return null;
  }
};

/** The blocks of a prose doc's whole state, or `null` when the doc format cannot read it. */
const readProseBlocks = (update: Uint8Array): ReadonlyArray<DocBlockInput> | null => {
  let ydoc: Y.Doc | undefined;
  try {
    ydoc = decodeYDocFromUpdate(update);
    return extractDocBlocks(readProseMirrorDocFromYDoc(ydoc));
  } catch {
    return null;
  } finally {
    ydoc?.destroy();
  }
};

const proseFormat: DocKindFormat = {
  inspectUpdate: inspectYjsUpdateFormat,
  readBlocks: readProseBlocks,
  marksComments: true,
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
  readBlocks: undefined,
  marksComments: false,
  stripCommentAnchors: plainUpdateOf,
  collectImageIds: () => [],
  rewriteImageIds: (update) => update,
  collectLinkPreviewUrls: () => [],
};

export const docKindFormats: Readonly<Record<DocKind, DocKindFormat>> = {
  doc: proseFormat,
  slides: formatlessKind,
  sheets: formatlessKind,
};

/** The steps for `kind` ({@link docKindFormats}). */
export const docKindFormatOf = (kind: DocKind): DocKindFormat => docKindFormats[kind];
