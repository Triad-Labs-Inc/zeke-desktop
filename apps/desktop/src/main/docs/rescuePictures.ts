import {
  collectDeckImageIdsFromYjsUpdate,
  rewriteDeckImageIdsInYjsUpdate,
} from "@zeke/doc-format/deckMedia";
import {
  collectWhiteboardImageIdsFromYjsUpdate,
  rewriteWhiteboardImageIdsInYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import type { DocKind } from "@zeke/shared/docRules";
import { Effect } from "effect";

/**
 * The pictures of a deck's or whiteboard's edits saved as a new private
 * one ("Save as a new private deck", `docRescue.ts`). A picture's `assetId`
 * names an image of the old document, which the person may no longer read,
 * so the copy takes its own:
 *
 * - A picture whose bytes this computer holds now (`keptImage`: main's
 *   picture memory, never the server) is uploaded to the copy, and
 *   the copy names the new image.
 * - Any other picture (not held here, or its upload refused) keeps its
 *   old id: its frame stays in place and shows as unavailable, and
 *   the person is told ({@link picturesNotKeptNotice}).
 *
 * Nothing here ever reads the old document's images from the server: the
 * person's access to it may be gone, and a rescue must not use it.
 *
 * Never log an id or bytes.
 */

/** How a kind's stored pictures are read and renamed; `undefined` for one whose copy keeps none. */
const pictureFormats = {
  slides: {
    collect: collectDeckImageIdsFromYjsUpdate,
    rewrite: rewriteDeckImageIdsInYjsUpdate,
  },
  whiteboard: {
    collect: collectWhiteboardImageIdsFromYjsUpdate,
    rewrite: rewriteWhiteboardImageIdsInYjsUpdate,
  },
  // A workbook holds none. A prose doc's copy names the old doc's images for now.
  sheets: undefined,
  doc: undefined,
} as const satisfies Record<DocKind, unknown>;

/** What saving a document's pictures in its copy did. */
export interface RescuePictures {
  /** The document's whole state, naming the copy's own images where it could. */
  readonly bytes: Uint8Array;
  /** How many pictures still name an image the copy does not have. */
  readonly notKept: number;
}

/** What the person reads once a copy is saved without some of its pictures. */
export const picturesNotKeptNotice = (notKept: number): string =>
  notKept === 1
    ? "1 picture couldn't be kept in this copy, so it shows as unavailable."
    : `${notKept} pictures couldn't be kept in this copy, so they show as unavailable.`;

/**
 * Gives the copy (`bytes`, a document's whole state) its own images (see the
 * top of this file): one at a time, so at most one image's bytes are on
 * their way at once. Bytes a `Y.Doc` cannot read are answered as they
 * are: the room refuses them anyway.
 */
export const keepRescuePictures = (options: {
  readonly kind: DocKind;
  readonly bytes: Uint8Array;
  /** The bytes of the old document's image `imageId` held on this computer now, never fetched. */
  readonly keptImage: (imageId: string) => Effect.Effect<Uint8Array | undefined>;
  /** Uploads `bytes` as an image of the copy: its id, or `undefined` when refused. */
  readonly upload: (bytes: Uint8Array) => Effect.Effect<string | undefined>;
}): Effect.Effect<RescuePictures> =>
  Effect.gen(function* () {
    const asIs = { bytes: options.bytes, notKept: 0 } as const;
    const format = pictureFormats[options.kind];
    if (format === undefined) {
      return asIs;
    }
    const imageIds = yield* Effect.try(() => format.collect(options.bytes)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (imageIds === undefined || imageIds.length === 0) {
      return asIs;
    }
    // An id kept as it is (mapped to itself) stays on its picture.
    const idMap = new Map<string, string>();
    let notKept = 0;
    for (const imageId of imageIds) {
      const held = yield* options.keptImage(imageId);
      const uploaded = held === undefined ? undefined : yield* options.upload(held);
      if (uploaded === undefined) {
        notKept += 1;
      }
      idMap.set(imageId, uploaded ?? imageId);
    }
    if (notKept === imageIds.length) {
      return { bytes: options.bytes, notKept };
    }
    const bytes = yield* Effect.try(() => format.rewrite(options.bytes, idMap)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    // Not rewritten: the copy is saved with the old ids, so no picture
    // counts as kept. The images just uploaded stay the copy's, unnamed
    // (they go with the copy, or with its sweep once deleted): taking them
    // back is more server calls for a case that should not happen, and
    // saving the edits matters more.
    return bytes === undefined
      ? { bytes: options.bytes, notKept: imageIds.length }
      : { bytes, notKept };
  });
