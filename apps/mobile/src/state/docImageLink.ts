import type { ImagePatch, NativeToEditorMessage } from "../lib/docEditorBridge.ts";
import { type DocImageInfo, docImageCopy } from "../lib/docMediaModel.ts";
import type { DocMedia } from "./docMedia.ts";

/**
 * The doc screen's images (Paper I3, I4), for `docEditorLink.ts`: the
 * sheet over a tapped image, what an editor changes there, and images
 * going up, in plain TypeScript so Vitest checks it without React Native.
 *
 * An image is uploaded here, with a quiet notice while it goes up, and
 * only its id and sides go to the page (`insertImage`, `replaceImage`).
 * Such a placement is an edit of the doc the page shows, so it goes only
 * to a page that shows one: one that finishes while the page loads again
 * (iOS ended its process, which a camera pick often does) waits here, not
 * in the outbox, where the doc's next copy would drop it; it goes once the
 * new page has that copy (`pageShowsDoc`). If the person may no longer
 * edit by then, or the doc closed, it is not placed and the doc says so.
 */

/** What the image link uses of the session's doc media. */
export type DocImageMedia = Pick<DocMedia, "uploadImage" | "imageFile">;

/** What the doc says about images going up: busy while one uploads, else why one failed. */
export interface ImageNotice {
  readonly message: string;
  readonly busy: boolean;
}

type Placement = Extract<
  NativeToEditorMessage,
  { readonly type: "insertImage" } | { readonly type: "replaceImage" }
>;

export const createDocImageLink = (options: {
  readonly docId: string;
  readonly media: DocImageMedia;
  /** Sends a message to the page (through the outbox). */
  readonly send: (message: NativeToEditorMessage) => void;
  /** Whether the person may change the doc's images now: an editor of a doc that takes edits. */
  readonly canEdit: () => boolean;
  /** Something the screen shows changed. */
  readonly changed: () => void;
}) => {
  const { docId, media } = options;
  let sheet: DocImageInfo | null = null;
  /** Images going up now: added (`insert`) or replacing one (`replace`). */
  let uploading: { insert: number; replace: number } = { insert: 0, replace: 0 };
  /** Why the last image did not go up, or was not placed, until another goes or it is dismissed. */
  let problem: string | null = null;
  /** Uploaded images the page could not take yet, in the order they finished. */
  let unplaced: Array<Placement> = [];
  /** Whether the page shows the doc's copy now, so a placement lands in it. */
  let pageShowsDoc = false;
  /** Whether the screen shows the doc: uploads that finish after it left place nothing. */
  let active = false;

  /** Drops what waits to be placed, saying why, when the person may no longer edit. */
  const dropUnplacedUnlessEditable = () => {
    if (unplaced.length === 0 || options.canEdit()) return false;
    unplaced = [];
    problem = docImageCopy.notPlaced;
    return true;
  };

  const place = (placement: Placement) => {
    if (!options.canEdit()) {
      problem = docImageCopy.notPlaced;
    } else if (pageShowsDoc) {
      options.send(placement);
    } else {
      unplaced.push(placement);
    }
  };

  /** Uploads an image for the page: added near the caret, or in place of `replacing`'s. */
  const upload = async (bytes: Uint8Array<ArrayBuffer>, replacing: string | null) => {
    if (!options.canEdit() || !active) return;
    const kind = replacing === null ? "insert" : "replace";
    uploading = { ...uploading, [kind]: uploading[kind] + 1 };
    problem = null;
    options.changed();
    const result = await media.uploadImage(docId, bytes).catch(() => ({
      ok: false as const,
      problem: docImageCopy.notLoaded,
    }));
    uploading = { ...uploading, [kind]: Math.max(0, uploading[kind] - 1) };
    if (!active) {
      // The doc closed while it went up: it is stored, but in no block.
      if (result.ok) problem = docImageCopy.notAdded;
      return;
    }
    if (!result.ok) {
      problem = result.problem;
    } else {
      place(
        replacing === null
          ? { type: "insertImage", image: result.value }
          : { type: "replaceImage", blockId: replacing, image: result.value },
      );
    }
    options.changed();
  };

  return {
    /** The image whose sheet is open, and what the doc says about images going up. */
    view: (gone: boolean) => ({
      imageSheet: gone ? null : sheet,
      imageNotice: gone
        ? null
        : uploading.insert + uploading.replace > 0
          ? {
              message: uploading.insert > 0 ? docImageCopy.uploading : docImageCopy.replacing,
              busy: true,
            }
          : problem === null
            ? null
            : { message: problem, busy: false },
    }),

    /** Before each render: what waits to be placed goes if the person may no longer edit. */
    checkAccess: () => {
      dropUnplacedUnlessEditable();
    },

    /** The page was given the doc's copy: images that finished meanwhile go in, in order. */
    pageShowsDoc: () => {
      pageShowsDoc = true;
      if (unplaced.length === 0 || dropUnplacedUnlessEditable()) return;
      const placing = unplaced;
      unplaced = [];
      for (const placement of placing) options.send(placement);
    },

    /** The page is loading again: it shows no doc until it gets the doc's copy. */
    pageEnded: () => {
      pageShowsDoc = false;
    },

    start: () => {
      active = true;
    },

    /** The screen left: nothing waiting is placed. */
    stop: () => {
      active = false;
      pageShowsDoc = false;
      if (unplaced.length > 0) {
        unplaced = [];
        problem = docImageCopy.notAdded;
      }
    },

    /** An image was tapped: its sheet opens. */
    openSheet: (image: DocImageInfo) => {
      sheet = image;
      options.changed();
    },

    /** The image sheet closed. */
    closeSheet: () => {
      if (sheet === null) return;
      sheet = null;
      options.changed();
    },

    /** The sheet gives way to something else, which renders the screen itself. */
    forgetSheet: () => {
      sheet = null;
    },

    /**
     * The image sheet's caption, size, alignment or alternative text; an
     * editor only. The sheet shows the change at once.
     */
    updateImage: (blockId: string, patch: ImagePatch) => {
      if (!options.canEdit()) return;
      options.send({ type: "updateImage", blockId, patch });
      if (sheet?.blockId === blockId) {
        sheet = { ...sheet, ...patch };
        options.changed();
      }
    },

    /** The image sheet's Delete image; an editor only. Undoable in the page. */
    deleteImage: (blockId: string) => {
      if (!options.canEdit()) return;
      options.send({ type: "deleteBlock", blockId });
      if (sheet?.blockId === blockId) sheet = null;
      options.changed();
    },

    /** The keyboard bar's Image (Paper I3): uploads the picked image and adds it near the caret. */
    addImage: (bytes: Uint8Array<ArrayBuffer>) => upload(bytes, null),

    /** The image sheet's Replace: uploads the picked image and shows it in the block's place. */
    replaceImage: (blockId: string, bytes: Uint8Array<ArrayBuffer>) => {
      if (sheet?.blockId === blockId) {
        sheet = null;
        options.changed();
      }
      return upload(bytes, blockId);
    },

    /** A picked image could not be used: the doc says why, as for a failed upload. */
    imagePickProblem: (why: string) => {
      problem = why;
      options.changed();
    },

    dismissImageNotice: () => {
      if (problem === null) return;
      problem = null;
      options.changed();
    },

    /** A file of the image for the large view and Share, or `null` when it cannot be had now. */
    imageFile: (imageId: string) => media.imageFile(docId, imageId),
  };
};

export type DocImageLink = ReturnType<typeof createDocImageLink>;
