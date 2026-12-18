import {
  collectDeckImageIdsFromYjsUpdate,
  rewriteDeckImageIdsInYjsUpdate,
} from "@zeke/doc-format/deckMedia";
import { stripDeckCommentAnchorsFromYjsUpdate } from "@zeke/doc-format/deckEditing";
import { Effect } from "effect";

/**
 * The pictures of a deck's edits saved as a new private deck ("Save as a
 * new private deck", `docRescue.ts`). A picture's `assetId` names an
 * image of the old deck, which the person may no longer read, so the copy
 * takes its own:
 *
 * - A picture whose bytes this computer holds now (`keptImage`: main's
 *   picture memory, never the server) is uploaded to the new deck, and
 *   the copy names the new image.
 * - Any other picture (not held here, or its upload refused) keeps its
 *   old id: its frame stays on the slide and shows as unavailable, and
 *   the person is told ({@link picturesNotKeptNotice}).
 *
 * Nothing here ever reads the old deck's images from the server: the
 * person's access to it may be gone, and a rescue must not use it.
 *
 * Never log an id or bytes.
 */

/**
 * A deck's whole state without its comment anchors, for its copy: the copy
 * has none of the old deck's comments. Bytes a `Y.Doc` cannot read are
 * answered as they are: the room refuses them anyway.
 */
export const withoutDeckCommentAnchors = (bytes: Uint8Array): Uint8Array => {
  try {
    return stripDeckCommentAnchorsFromYjsUpdate(bytes);
  } catch {
    return bytes;
  }
};

/** What saving a deck's pictures in its copy did. */
export interface DeckRescuePictures {
  /** The deck's whole state, naming the copy's own images where it could. */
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
 * Gives the copy (`bytes`, a deck's whole state) its own images (see the
 * top of this file): one at a time, so at most one image's bytes are on
 * their way at once. Bytes a `Y.Doc` cannot read are answered as they
 * are: the room refuses them anyway.
 */
export const keepDeckRescuePictures = (options: {
  readonly bytes: Uint8Array;
  /** The bytes of the old deck's image `imageId` held on this computer now, never fetched. */
  readonly keptImage: (imageId: string) => Effect.Effect<Uint8Array | undefined>;
  /** Uploads `bytes` as an image of the new deck: its id, or `undefined` when refused. */
  readonly upload: (bytes: Uint8Array) => Effect.Effect<string | undefined>;
}): Effect.Effect<DeckRescuePictures> =>
  Effect.gen(function* () {
    const asIs = { bytes: options.bytes, notKept: 0 } as const;
    const imageIds = yield* Effect.try(() => collectDeckImageIdsFromYjsUpdate(options.bytes)).pipe(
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
    const bytes = yield* Effect.try(() =>
      rewriteDeckImageIdsInYjsUpdate(options.bytes, idMap),
    ).pipe(Effect.orElseSucceed(() => undefined));
    // Not rewritten: the copy is saved with the old ids, so no picture
    // counts as kept. The images just uploaded stay the copy's, unnamed
    // (they go with the copy, or with its sweep once deleted): taking them
    // back is more server calls for a case that should not happen, and
    // saving the edits matters more.
    return bytes === undefined
      ? { bytes: options.bytes, notKept: imageIds.length }
      : { bytes, notKept };
  });
