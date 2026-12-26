import {
  inspectYjsUpdateFormat,
  rebuildDocYjsUpdate,
  rewriteDocImageIdsInYjsUpdate,
} from "@zeke/doc-format";
import { deckFromYjsUpdate, deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import {
  type Whiteboard,
  whiteboardFromYjsUpdate,
  whiteboardToYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import { whiteboardFromStudioBoard } from "@zeke/doc-format/whiteboardFile";
import { workbookFromYjsUpdate, workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  extractStudioBoardBodyFromEnvelope,
  studioBoardVersion,
  withoutFrozenCards,
} from "@zeke/shared/studioBoards";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import { extractStudioDocBodyFromEnvelope } from "@zeke/shared/studioDocs";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { extractSheetsWorkbookFromEnvelope } from "@zeke/shared/studioSheets";
import {
  collectEnvelopeAndDeckCharts,
  collectReferencedSlideAssetIds,
  extractSlidesDeckFromEnvelope,
  mapSlidePictureIds,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { studioSlidesInlineCharts } from "@zeke/shared/studioSlidesCharts";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { createHash } from "node:crypto";
import { type StudioPublishKind, studioPublishKindOf } from "../../studioPublishKinds.ts";
import {
  normalizePrivateDocUpdate,
  privateDocContentOf,
  readPrivateDocSnapshot,
} from "./studioDocYjs.ts";

/**
 * A Studio document's seed for a Space: the one place that decides what of
 * a local document leaves this computer when it is published.
 *
 * Each kind's builder reads only the parts its Space kind stores and writes
 * them with that kind's Yjs converter, which never stores what is worked out
 * locally. A workbook sends its sheets, cell inputs, formats, named ranges
 * and chart bindings (`workbookToYjsUpdate`); never its calculated values,
 * formatted text, chart specs, IronCalc snapshot or evaluation summary,
 * never the envelope's id, title or metadata (which can name the file it
 * was imported from), and nothing of the library, chats or history around
 * it. A prose doc sends its blocks, marks and images, written afresh so
 * none of its editing history leaves, never comment marks or link previews.
 * A deck sends its slides, objects, speaker notes and theme in the Space
 * deck layout (`deckToYjsUpdate`), with the data of each chart its slides
 * show from outside the deck written into the slides; never the charts
 * no slide shows, and no comment anchors (a Studio deck holds none).
 * A whiteboard sends its look and the items this app can read, written
 * afresh; never what a private copy's cards froze (`boardSourceOf`), which
 * is one person's to see, nor the pictures of those.
 * Its size is checked here, before anything is sent.
 *
 * A kind whose documents hold images reports the images its seed names
 * (`images`): only those the document shows, never the rest of its
 * declared assets. The seed is built with a local id for each, and built
 * again for the wire with the id the Space gave each staged image
 * (`withImageIds`, `studioPublish.ts`): the library file id, the asset id
 * and any file name never leave this computer.
 */

/** One image a seed names: its local id in the seed, and the library file holding it. */
export interface StudioPublishImageRef {
  readonly localId: string;
  readonly libraryFileId: string;
}

export type StudioPublishSeed =
  | {
      readonly ok: true;
      readonly kind: StudioPublishKind;
      readonly update: Uint8Array;
      readonly formatVersion: number;
      /**
       * SHA-256 hex of what `update` holds, the same for the same content
       * however often it is built: the update's own bytes are not, as each
       * build writes under a new Yjs client id.
       */
      readonly sha256: string;
      /** The images the seed names, each local id once; none for a kind without images. */
      readonly images: ReadonlyArray<StudioPublishImageRef>;
      /**
       * The seed with each image's local id replaced by `serverIdOf`'s, or
       * `null` when it cannot be built or is over the size limit.
       */
      readonly withImageIds: (serverIdOf: (localId: string) => string) => Uint8Array | null;
    }
  | { readonly ok: false; readonly reason: "not-publishable" | "too-large" };

/** How one kind builds its seed. */
export interface StudioPublishSeedBuilder {
  /**
   * The seed of `envelope`; `imageIdOf` names each image in it (its local
   * id when left out).
   */
  readonly build: (
    envelope: StudioDocumentEnvelope,
    imageIdOf?: (localId: string) => string,
  ) => Uint8Array | null;
  /** What a seed holds, as the Space reads it, in a form that is the same for the same content. */
  readonly contentOf: (update: Uint8Array) => string;
  /** The images the document shows, for a kind that holds images. */
  readonly imagesOf?: (envelope: StudioDocumentEnvelope) => ReadonlyArray<StudioPublishImageRef>;
}

/**
 * A prose doc's state as it reads, its declared images by `imageId`, or
 * `null` when it does not read or names an image it does not declare.
 */
const docSourceOf = (envelope: StudioDocumentEnvelope) => {
  const body = extractStudioDocBodyFromEnvelope(envelope);
  const reading = body === null ? null : readPrivateDocSnapshot(body.snapshot);
  if (reading === null) {
    return null;
  }
  const declared = new Map(envelope.assets.map((asset) => [asset.assetId, asset]));
  const images = reading.imageIds.map((localId) => ({ localId, asset: declared.get(localId) }));
  if (images.some((image) => image.asset === undefined)) {
    return null;
  }
  return {
    update: reading.update,
    images: images.flatMap((image) =>
      image.asset === undefined
        ? []
        : [{ localId: image.localId, libraryFileId: image.asset.libraryFileId }],
    ),
  };
};

/**
 * A prose doc's seed: its blocks, marks and images, written afresh
 * (`rebuildDocYjsUpdate`) so none of its local history (deleted text, the
 * editor's client ids) leaves; without comment marks or link previews
 * (`normalizePrivateDocUpdate`), each image named by `imageIdOf`.
 */
const buildDocSeed = (
  envelope: StudioDocumentEnvelope,
  imageIdOf?: (localId: string) => string,
): Uint8Array | null => {
  const source = docSourceOf(envelope);
  if (source === null) {
    return null;
  }
  try {
    const plain = normalizePrivateDocUpdate(source.update);
    const named =
      source.images.length === 0
        ? plain
        : rewriteDocImageIdsInYjsUpdate(
            plain,
            new Map(source.images.map(({ localId }) => [localId, imageIdOf?.(localId) ?? localId])),
          );
    const seed = rebuildDocYjsUpdate(named);
    return inspectYjsUpdateFormat(seed)?.empty === false ? seed : null;
  } catch {
    return null;
  }
};

/**
 * `deck` with each chart object that shows a chart held outside the deck
 * (`charts`: the envelope's) given that chart's data, as a Space deck holds
 * no charts outside its slides. A chart several objects show is written
 * into the first of them; the others keep showing it by id, from there, as
 * they followed it in Studio.
 */
const withOutsideChartsInlined = (
  deck: StudioSlidesDeck,
  charts: ReadonlyArray<StudioChartSpec>,
): StudioSlidesDeck => {
  const inDeck = new Set(studioSlidesInlineCharts(deck).map((chart) => chart.id));
  const outside = new Map(
    charts.filter((chart) => !inDeck.has(chart.id)).map((chart) => [chart.id, chart]),
  );
  const placed = new Set<string>();
  return {
    ...deck,
    slides: deck.slides.map((slide) => ({
      ...slide,
      elements: slide.elements.map((element) => {
        if (element.kind !== "chart" || element.chart !== undefined) {
          return element;
        }
        const chart = element.chartId === undefined ? undefined : outside.get(element.chartId);
        if (chart === undefined || placed.has(chart.id)) {
          return element;
        }
        placed.add(chart.id);
        return { ...element, chart };
      }),
    })),
  };
};

/**
 * A Studio deck as a Space takes it ({@link withOutsideChartsInlined}), and
 * the pictures its slides show (backgrounds and image objects), in slide
 * order; `null` when the deck does not read, has no slides, or shows a
 * picture it does not declare.
 */
const deckSourceOf = (envelope: StudioDocumentEnvelope) => {
  const deck = extractSlidesDeckFromEnvelope(envelope);
  if (deck === null || deck.slides.length === 0) {
    return null;
  }
  const declared = new Map(envelope.assets.map((asset) => [asset.assetId, asset]));
  const images: Array<StudioPublishImageRef> = [];
  for (const localId of collectReferencedSlideAssetIds(deck)) {
    const asset = declared.get(localId);
    if (asset === undefined) {
      return null;
    }
    images.push({ localId, libraryFileId: asset.libraryFileId });
  }
  return {
    deck: withOutsideChartsInlined(deck, collectEnvelopeAndDeckCharts(envelope, deck)),
    images,
  };
};

/** A deck's seed: a new Yjs document in the Space deck layout, each picture named by `imageIdOf`. */
const buildDeckSeed = (
  envelope: StudioDocumentEnvelope,
  imageIdOf?: (localId: string) => string,
): Uint8Array | null => {
  const source = deckSourceOf(envelope);
  if (source === null) {
    return null;
  }
  try {
    const deck = imageIdOf === undefined ? source.deck : mapSlidePictureIds(source.deck, imageIdOf);
    return deckToYjsUpdate(deck);
  } catch {
    return null;
  }
};

/**
 * What a deck seed holds, with each picture's id replaced by its rank among
 * the seed's picture ids, sorted (`#0`, `#1`, …): the same for the same
 * deck however its pictures are named, while the publish's hash pairs each
 * id, in that sorted order, with its bytes' hash (`seedSha256` in
 * `studioPublish.ts`), so two pictures swapping places is still a change.
 */
const deckContentOf = (update: Uint8Array): string => {
  const deck = deckFromYjsUpdate(update);
  const ranks = new Map(
    [...collectReferencedSlideAssetIds(deck)].toSorted().map((id, rank) => [id, `#${rank}`]),
  );
  return JSON.stringify(mapSlidePictureIds(deck, (id) => ranks.get(id) ?? "#"));
};

const withPictureIds = (
  { look, items }: Whiteboard,
  idOf: (id: string) => string,
): Pick<Whiteboard, "look" | "items"> => ({
  look,
  items: items.map((item) =>
    item.type === "picture" ? { ...item, assetId: idOf(item.assetId) } : item,
  ),
});

/**
 * A Studio whiteboard as a Space takes it, and the pictures on it; `null`
 * when it is of a newer format or shows a picture it does not declare. The
 * one place frozen cards are taken out: every seed, a retry's too, is built
 * from what this answers. An item this app cannot read is left out, since
 * nothing can say what it holds; the dialog says so (`boardPublishKind`).
 */
const boardSourceOf = (envelope: StudioDocumentEnvelope) => {
  const body = extractStudioBoardBodyFromEnvelope(envelope);
  if (body === null || body.version > studioBoardVersion) {
    return null;
  }
  const board = whiteboardFromStudioBoard(withoutFrozenCards(body));
  const declared = new Map(envelope.assets.map((asset) => [asset.assetId, asset]));
  const images: Array<StudioPublishImageRef> = [];
  for (const item of board.items) {
    if (item.type !== "picture") continue;
    const asset = declared.get(item.assetId);
    if (asset === undefined) {
      return null;
    }
    images.push({ localId: item.assetId, libraryFileId: asset.libraryFileId });
  }
  return { board, images };
};

const buildBoardSeed = (
  envelope: StudioDocumentEnvelope,
  imageIdOf: (localId: string) => string = (id) => id,
): Uint8Array | null => {
  try {
    const source = boardSourceOf(envelope);
    return source === null ? null : whiteboardToYjsUpdate(withPictureIds(source.board, imageIdOf));
  } catch {
    return null;
  }
};

/** What a whiteboard's seed holds, its pictures' ids by rank as a deck's are ({@link deckContentOf}). */
const boardContentOf = (update: Uint8Array): string => {
  const board = whiteboardFromYjsUpdate(update);
  const ids = new Set(board.items.flatMap((item) => (item.type === "picture" ? item.assetId : [])));
  const ranks = new Map([...ids].toSorted().map((id, rank) => [id, `#${rank}`]));
  return JSON.stringify(
    withPictureIds(board, (id) => ranks.get(id) ?? "#"),
    (_key, value: unknown) =>
      value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value,
  );
};

const seedBuilders: Partial<Record<StudioPublishKind["docKind"], StudioPublishSeedBuilder>> = {
  sheets: {
    build: (envelope) => {
      const workbook = extractSheetsWorkbookFromEnvelope(envelope);
      return workbook === null ? null : workbookToYjsUpdate(workbook);
    },
    contentOf: (update) => JSON.stringify(workbookFromYjsUpdate(update)),
  },
  doc: {
    build: buildDocSeed,
    // Image ids are left out: each build names them anew, and the publish
    // hashes each image's bytes into the seed's hash itself.
    contentOf: privateDocContentOf,
    imagesOf: (envelope) => docSourceOf(envelope)?.images ?? [],
  },
  slides: {
    build: buildDeckSeed,
    // Picture ids are left out, as a prose doc's image ids are.
    contentOf: deckContentOf,
    imagesOf: (envelope) => deckSourceOf(envelope)?.images ?? [],
  },
  whiteboard: {
    build: buildBoardSeed,
    contentOf: boardContentOf,
    imagesOf: (envelope) => boardSourceOf(envelope)?.images ?? [],
  },
};

/** The seed of `envelope` for its Space kind, or why it cannot be published. */
export const buildStudioPublishSeed = (
  envelope: StudioDocumentEnvelope,
  builders: Partial<Record<StudioPublishKind["docKind"], StudioPublishSeedBuilder>> = seedBuilders,
): StudioPublishSeed => {
  const kind = studioPublishKindOf(envelope.kind);
  const builder = kind === undefined ? undefined : builders[kind.docKind];
  if (kind === undefined || builder === undefined) {
    return { ok: false, reason: "not-publishable" };
  }
  const update = builder.build(envelope);
  if (update === null) {
    return { ok: false, reason: "not-publishable" };
  }
  if (update.byteLength > docMaxEncodedBytes) {
    return { ok: false, reason: "too-large" };
  }
  return {
    ok: true,
    kind,
    update,
    formatVersion: newestDocFormatVersionOf(kind.docKind),
    sha256: createHash("sha256").update(builder.contentOf(update)).digest("hex"),
    images: uniqueByLocalId(builder.imagesOf?.(envelope) ?? []),
    withImageIds: (serverIdOf) => {
      const rebuilt = builder.build(envelope, serverIdOf);
      return rebuilt === null || rebuilt.byteLength > docMaxEncodedBytes ? null : rebuilt;
    },
  };
};

const uniqueByLocalId = (refs: ReadonlyArray<StudioPublishImageRef>) => {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    if (seen.has(ref.localId)) {
      return false;
    }
    seen.add(ref.localId);
    return true;
  });
};
