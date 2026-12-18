import { type DocImagePlace, docImageUrl } from "@zeke/shared/docImageRules";
import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";
import {
  collectReferencedSlideAssetIds,
  studioMaxSlideImageBytes,
  studioSlideImageMimeTypes,
  studioSlideImageRefusals,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import type { SlidesImageAnswer, SlidesSession, SlidesSessionSnapshot } from "./slidesSession.ts";
import { type SpaceDeck, spaceDeckReadOnly } from "./spaceDeck.ts";

/**
 * The Slides editor's session for a Space deck (`slidesSession.ts`): each
 * edit is written at once into the window's Yjs copy (`spaceDeck.ts`),
 * which main sends on (`DocSync.ts`); offline edits wait in main's queue.
 * There is nothing to save and never a conflict: `problem` is always
 * `null`, so the editor shows no Reload latest or Reapply. Undo and redo
 * are the copy's Yjs undo, this person's edits only.
 *
 * Pictures are the doc's images (`doc_images`): an image element's
 * `assetId` is an image's id. Taking one uploads it at once (the window's
 * `uploadDocImage`), within Studio's slide picture limits; a deck's image
 * leaves its stored format as it is (`docImageFormatVersionOf`). A picture
 * this session took shows from its own bytes until the editor is closed
 * ({@link SlidesSessionSnapshot.addedImages}); every other one is drawn
 * from its doc image address ({@link spaceDeckPictureAddresses}).
 */

/** What uploading a picture to the doc answered: the doc image's id and what the server read. */
export type SpaceDeckImageUpload =
  | {
      readonly ok: true;
      readonly imageId: string;
      readonly contentType: string;
      readonly width: number;
      readonly height: number;
    }
  | { readonly ok: false; readonly message: string };

export interface SpaceSlidesSessionOptions {
  readonly deck: SpaceDeck;
  /** Whether the doc session lets the person edit now (role, connection, format). */
  readonly canEdit: boolean;
  /**
   * The doc session's say read at the moment of each edit, ahead of
   * `setCanEdit`: a role lost or the size limit reached before React
   * re-renders never lets an edit into the copy.
   */
  readonly canEditNow?: () => boolean;
  /** Adds a picture's bytes to the doc as one of its images (editors only). */
  readonly uploadImage: (bytes: Uint8Array) => Promise<SpaceDeckImageUpload>;
}

export interface SpaceSlidesSession extends SlidesSession {
  /** The doc session's say on editing changed (a role, the connection). */
  readonly setCanEdit: (canEdit: boolean) => void;
  readonly destroy: () => void;
}

const slideImageTypes: ReadonlySet<string> = new Set(studioSlideImageMimeTypes);

/** A picture's bytes as a data URL, in chunks so a large one never overflows the call stack. */
const dataUrlOf = (mimeType: string, bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
};

/**
 * Every picture `deck` shows, by its doc image id, at its doc image
 * address (`zeke-file://doc-image/…`), which main answers with the
 * account's token.
 */
export const spaceDeckPictureAddresses = (
  deck: StudioSlidesDeck,
  doc: Omit<DocImagePlace, "imageId">,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    [...collectReferencedSlideAssetIds(deck)].map((imageId) => [
      imageId,
      docImageUrl({ ...doc, imageId }),
    ]),
  );

export const makeSpaceSlidesSession = (options: SpaceSlidesSessionOptions): SpaceSlidesSession => {
  const { deck: spaceDeck } = options;
  const listeners = new Set<() => void>();
  let canEdit = options.canEdit;
  let addedImages: Readonly<Record<string, StudioSlideResolvedAsset>> = {};
  let snapshot: SlidesSessionSnapshot | null = null;

  const canEditNow = options.canEditNow ?? (() => true);
  const editable = () => canEdit && canEditNow() && !spaceDeck.unsupportedFormat();

  const build = (): SlidesSessionSnapshot => {
    const deck = spaceDeck.deck();
    const pictureIds = new Set(collectReferencedSlideAssetIds(deck));
    for (const id of Object.keys(addedImages)) pictureIds.add(id);
    const can = editable();
    return {
      deck,
      addedImages,
      pictureIds,
      canEdit: can,
      canUndo: can && spaceDeck.canUndo(),
      canRedo: can && spaceDeck.canRedo(),
      // Every edit is in the copy at once; sending it is main's.
      saving: false,
      problem: null,
      notice: null,
    };
  };

  const changed = () => {
    snapshot = null;
    for (const listener of listeners) listener();
  };
  const unsubscribe = spaceDeck.subscribe(changed);

  return {
    getSnapshot: () => {
      snapshot ??= build();
      return snapshot;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply: (commands, applyOptions) =>
      editable() ? spaceDeck.apply(commands, applyOptions) : spaceDeckReadOnly,
    addImage: async (image, imageOptions): Promise<SlidesImageAnswer> => {
      if (!editable()) return { ok: false, message: spaceDeckReadOnly };
      // Refused before its bytes are read; the server checks the bytes again.
      if (image.type !== "" && !slideImageTypes.has(image.type)) {
        return { ok: false, message: studioSlideImageRefusals.notAPicture };
      }
      if (image.size > studioMaxSlideImageBytes) {
        return { ok: false, message: studioSlideImageRefusals.tooLarge };
      }
      const shown = collectReferencedSlideAssetIds(spaceDeck.deck()).size;
      if (shown + imageOptions.adds > studioMaxDocumentAssets) {
        return { ok: false, message: studioSlideImageRefusals.tooMany };
      }
      const bytes = new Uint8Array(await image.arrayBuffer());
      const answer = await options.uploadImage(bytes);
      if (!answer.ok) return { ok: false, message: answer.message };
      if (!slideImageTypes.has(answer.contentType)) {
        return { ok: false, message: studioSlideImageRefusals.notAPicture };
      }
      addedImages = {
        ...addedImages,
        [answer.imageId]: {
          dataUrl: dataUrlOf(answer.contentType, bytes),
          mimeType: answer.contentType,
        },
      };
      changed();
      return {
        ok: true,
        assetId: answer.imageId,
        size: { width: answer.width, height: answer.height },
      };
    },
    undo: () => {
      if (editable()) spaceDeck.undo();
    },
    redo: () => {
      if (editable()) spaceDeck.redo();
    },
    // Nothing waits here: an edit is in the copy at once, and main keeps it until sent.
    whenSaved: () => Promise.resolve(true),
    setCanEdit: (next) => {
      if (next === canEdit) return;
      canEdit = next;
      changed();
    },
    destroy: () => {
      unsubscribe();
      listeners.clear();
    },
  };
};
