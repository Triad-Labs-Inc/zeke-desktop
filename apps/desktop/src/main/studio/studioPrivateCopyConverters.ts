import {
  collectDocImageIdsFromYjsUpdate,
  inspectYjsUpdateFormat,
  rebuildDocYjsUpdate,
  rewriteDocImageIdsInYjsUpdate,
} from "@zeke/doc-format";
import { workbookFromYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { validateStudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { type DocKind, docStartFormatVersion, isDocKind } from "@zeke/shared/docRules";
import type { StudioDocBody } from "@zeke/shared/studioDocs";
import type { StudioDocumentAssetRef } from "@zeke/shared/studioDocumentContracts";
import {
  type StudioPrivateCopyKind,
  studioPrivateCopyKindOf,
} from "../../studioPrivateCopyKinds.ts";
import { hasDocBlocks, normalizePrivateDocUpdate } from "./studioDocYjs.ts";

/**
 * A Space document's Yjs state as the body of a new Studio document: the
 * one place that decides what of a Space document a private copy holds.
 *
 * Each kind's converter reads only the parts its Studio kind stores, with
 * that kind's Yjs reader. A workbook keeps its sheets, cell inputs and
 * formulas, formats, column widths, row heights, merges, named ranges and
 * chart bindings (`workbookFromYjsUpdate`); the Space's comments and
 * version history are not in its Yjs state and so never come along, and
 * its values are calculated afresh by Studio's engine when it is saved.
 *
 * A kind whose documents hold images says which images a state names
 * (`collectImageIds`); `studioPrivateCopy.ts` downloads and checks each,
 * adds them to Studio's library, and the converter then names each by the
 * library file holding it (`importedImages`), declared as the new
 * document's `assets`.
 */

/** A Space image added to Studio's library for a private copy, by its Space image id. */
export interface ImportedPrivateCopyImage {
  /** The id the new document names it by. */
  readonly assetId: string;
  readonly libraryFileId: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
}

export type StudioPrivateCopyBody =
  | {
      readonly ok: true;
      readonly kind: StudioPrivateCopyKind;
      readonly initialBody: Readonly<Record<string, unknown>>;
      /** The library images the body names; none for a kind without images. */
      readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
    }
  | { readonly ok: false };

/** How one kind becomes a Studio body. */
export interface StudioPrivateCopyConverter {
  /** The body of `state`, naming each image by `importedImages`, or `null` when it cannot be copied. */
  readonly convert: (
    state: Uint8Array,
    importedImages: ReadonlyMap<string, ImportedPrivateCopyImage>,
  ) => {
    readonly initialBody: Readonly<Record<string, unknown>>;
    readonly assets?: ReadonlyArray<StudioDocumentAssetRef>;
  } | null;
  /** The Space image ids `state` names, for a kind that holds images. */
  readonly collectImageIds?: (state: Uint8Array) => ReadonlyArray<string>;
}

export type StudioPrivateCopyConverters = Partial<Record<DocKind, StudioPrivateCopyConverter>>;

const sheetsBody = (state: Uint8Array) => {
  let workbook;
  try {
    workbook = workbookFromYjsUpdate(state);
  } catch {
    // Bytes Yjs cannot apply.
    return null;
  }
  // A workbook nobody has written, or whose last sheets were deleted at
  // once, reads with no sheet: there is nothing to copy.
  if (workbook.sheets.length === 0 || !validateStudioSheetsWorkbook(workbook).ok) {
    return null;
  }
  return { workbook };
};

/**
 * A Space prose doc as a private doc: its blocks, marks and images written
 * afresh (`rebuildDocYjsUpdate`, so none of the Space's history comes
 * along), without comment marks, each link preview a paragraph holding its
 * link (`normalizePrivateDocUpdate`), and each image named by the asset the
 * copy declares for it. `null` when an image was not added.
 */
const docBody = (
  state: Uint8Array,
  importedImages: ReadonlyMap<string, ImportedPrivateCopyImage>,
) => {
  // A doc nobody has written in, or a state that is not a prose doc, holds
  // no block: there is nothing to copy.
  if (!hasDocBlocks(state)) {
    return null;
  }
  const imageIds = collectDocImageIdsFromYjsUpdate(state);
  const idMap = new Map<string, string>();
  const assets: Array<StudioDocumentAssetRef> = [];
  for (const imageId of imageIds) {
    // The copy downloads each image under its lowercase Space id.
    const image = importedImages.get(imageId.toLowerCase());
    if (image === undefined) {
      return null;
    }
    idMap.set(imageId, image.assetId);
    if (!assets.some((asset) => asset.assetId === image.assetId)) {
      assets.push({
        assetId: image.assetId,
        libraryFileId: image.libraryFileId,
        mimeType: image.mimeType,
      });
    }
  }
  const plain = normalizePrivateDocUpdate(state);
  const named = imageIds.length === 0 ? plain : rewriteDocImageIdsInYjsUpdate(plain, idMap);
  const update = normalizePrivateDocUpdate(rebuildDocYjsUpdate(named));
  const format = inspectYjsUpdateFormat(update);
  if (format === null || format.empty) {
    return null;
  }
  const body: StudioDocBody = {
    snapshot: Buffer.from(update).toString("base64"),
    formatVersion: Math.max(docStartFormatVersion, format.requiredFormatVersion),
  };
  return { initialBody: { ...body }, assets };
};

const converters: StudioPrivateCopyConverters = {
  sheets: {
    convert: (state) => {
      const body = sheetsBody(state);
      return body === null ? null : { initialBody: body };
    },
  },
  doc: {
    collectImageIds: collectDocImageIdsFromYjsUpdate,
    convert: docBody,
  },
};

/** A Space image id: a uuid, which is all the server names an image by. */
const imageIdShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Space image ids `state`, a document of `docKind`, names, each once;
 * `null` when they cannot be read (bytes Yjs cannot apply, or an id that
 * is not one). None for a kind without images.
 */
export const privateCopyImageIds = (
  docKind: string,
  state: Uint8Array,
  kinds: StudioPrivateCopyConverters = converters,
): ReadonlyArray<string> | null => {
  const collect = isDocKind(docKind) ? kinds[docKind]?.collectImageIds : undefined;
  if (collect === undefined) {
    return [];
  }
  let ids: ReadonlyArray<string>;
  try {
    ids = collect(state);
  } catch {
    return null;
  }
  if (ids.some((id) => !imageIdShape.test(id))) {
    return null;
  }
  return [...new Set(ids.map((id) => id.toLowerCase()))];
};

/** The Studio body of `state`, a document of `docKind`, or that it cannot be copied. */
export const convertForPrivateCopy = (
  docKind: string,
  state: Uint8Array,
  importedImages: ReadonlyMap<string, ImportedPrivateCopyImage> = new Map(),
  kinds: StudioPrivateCopyConverters = converters,
): StudioPrivateCopyBody => {
  if (!isDocKind(docKind)) {
    return { ok: false };
  }
  const kind = studioPrivateCopyKindOf(docKind);
  const converter = kinds[docKind];
  if (kind === undefined || converter === undefined) {
    return { ok: false };
  }
  let converted;
  try {
    converted = converter.convert(state, importedImages);
  } catch {
    return { ok: false };
  }
  return converted === null
    ? { ok: false }
    : { ok: true, kind, initialBody: converted.initialBody, assets: converted.assets ?? [] };
};
