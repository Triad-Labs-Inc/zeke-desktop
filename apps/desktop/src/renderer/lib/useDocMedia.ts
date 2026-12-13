import type {
  DocImageAdapter,
  DocImageViewInfo,
  DocLinkPreviewAdapter,
  DocLinkPreviewData,
  UploadedDocImage,
} from "@zeke/doc-editor";
import { docImageUrl } from "@zeke/shared/docImageRules";
import { docLinkPreviewPictureUrl } from "@zeke/shared/docLinkPreviewRules";
import { useCallback, useMemo, useRef, useState } from "react";
import type { DocLinkPreviewEncoded, DocsAnswer } from "../../docsIpc.ts";
import { copyImageOnScreen } from "./clipboard.ts";

/**
 * What the doc editor needs for one open doc's images and link previews,
 * answered through the main process: the window holds ids only, never a
 * token or an address on another site.
 *
 * - Images draw from `zeke-file://doc-image/…` (`docImageUrl`); a link
 *   preview's pictures from `zeke-file://doc-link-preview/…`. Main fetches
 *   them with the account's token (`DocMediaPictures`).
 * - Uploading, picking and resolving a pasted link are for an editor
 *   only (`canEdit`); without them, the editor offers none of it.
 * - Link previews come from the doc's own list (`listDocLinkPreviews`),
 *   which anyone who may open the doc may read, loaded once per doc and
 *   kept in memory: a link the list does not have (a preview someone just
 *   added) reads it once more, and a page still `loading` reads it again
 *   each time the editor asks. Concurrent reads share one request.
 * - Copy image copies the picture on screen, as a message's picture is
 *   copied (`copyImageOnScreen`): Chromium copies what it drew, so a GIF
 *   and a WebP copy too. Save goes through main, once at a time per image.
 * - The read-only adapters (for a version in History) draw and open
 *   images and show previews, and change nothing.
 *
 * Each adapter is stable for as long as the doc and what the person may
 * do stay the same, as the editor asks.
 */

/** What a failed action says when main answered nothing usable. */
const failedSentence = "That didn't work. Try again in a moment.";

/** What a failed Copy image says. */
export const notCopiedSentence = "Couldn't copy the image.";

/** What a failed Copy image says to the log: a fixed sentence, never the image. */
const copyFailedLog = "Could not copy a doc image";

/**
 * The `<img>` of the image block `blockId` the person acted on: the one
 * holding the focus (its own toolbar's menu), else the last one drawn (a
 * version in History draws over the doc). `null` while none is drawn.
 */
export const docImageElementOf = (blockId: string): HTMLImageElement | null => {
  const blocks = [...document.querySelectorAll<HTMLElement>("[data-block-id]")].filter(
    (element) => element.getAttribute("data-block-id") === blockId,
  );
  const block = blocks.find((element) => element.contains(document.activeElement)) ?? blocks.at(-1);
  return block?.querySelector("img") ?? null;
};

/** After the next frame: the menu that asked has closed, and nothing covers the picture. */
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** An upload the person cancelled: the editor drops its answer. */
const abortError = () => new DOMException("The upload was cancelled.", "AbortError");

/** The preview as the editor takes it: the wire's fields, as they are. */
const previewData = (preview: DocLinkPreviewEncoded): DocLinkPreviewData => preview;

/** Placeholder returned on transient list failure so `DocLinkPreviewView` retries. */
const retryLoading = (url: string): DocLinkPreviewData => ({
  pageId: "",
  url,
  state: "loading",
  hasImage: false,
  hasIcon: false,
});

/**
 * One doc's link previews, by link: loaded from `load` once, read again
 * (one request at a time) for a link it lacks or a page still loading.
 * A transient load failure stays `loading` rather than `null`, so the
 * editor's retry loop recovers once the connection returns.
 */
export const createLinkPreviewCache = (
  load: () => Promise<DocsAnswer<ReadonlyArray<DocLinkPreviewEncoded>>>,
) => {
  const byUrl = new Map<string, DocLinkPreviewData>();
  // Links confirmed absent after a successful refresh.
  const missedOnce = new Set<string>();
  let loaded = false;
  let running: Promise<boolean> | null = null;

  const refresh = (): Promise<boolean> => {
    if (running !== null) {
      return running;
    }
    running = load()
      .then(
        (answer) => {
          if (answer.status !== "done") {
            return false;
          }
          loaded = true;
          for (const preview of answer.value) {
            byUrl.set(preview.url, previewData(preview));
          }
          return true;
        },
        () => false,
      )
      .finally(() => {
        running = null;
      });
    return running;
  };

  const read = async (url: string): Promise<DocLinkPreviewData | null> => {
    if (!loaded) {
      const ok = await refresh();
      if (!ok) {
        return byUrl.get(url) ?? retryLoading(url);
      }
    }
    const cached = byUrl.get(url);
    if (cached !== undefined && cached.state !== "loading") {
      return cached;
    }
    if (cached !== undefined || !missedOnce.has(url)) {
      const ok = await refresh();
      if (!ok) {
        return byUrl.get(url) ?? retryLoading(url);
      }
      if (!byUrl.has(url)) {
        missedOnce.add(url);
      }
    }
    return byUrl.get(url) ?? null;
  };

  return {
    read,
    cached: (url: string) => byUrl.get(url),
    put: (preview: DocLinkPreviewData) => {
      byUrl.set(preview.url, preview);
    },
  };
};

export type DocImageSaveOutcome =
  | { readonly kind: "saved" }
  | { readonly kind: "canceled" }
  | { readonly kind: "failed"; readonly message: string };

export interface DocMediaController {
  /** For the open doc: uploads and pasted links too when the person may edit. */
  readonly imageAdapter: DocImageAdapter;
  readonly linkPreviewAdapter: DocLinkPreviewAdapter;
  /** For a version in History: draws, opens, saves and copies, never changes anything. */
  readonly readOnlyImageAdapter: DocImageAdapter;
  readonly readOnlyLinkPreviewAdapter: DocLinkPreviewAdapter;
  /** The image opened large, or `null`. */
  readonly lightbox: DocImageViewInfo | null;
  readonly closeLightbox: () => void;
  /** Saves an image where the person chooses; canceled when dismissed or already saving. */
  readonly saveImage: (image: DocImageViewInfo) => Promise<DocImageSaveOutcome>;
  /** The last thing about images that went wrong outside the editor's own cards, or `null`. */
  readonly notice: string | null;
  readonly clearNotice: () => void;
}

export function useDocMedia({
  accountId,
  workspaceId,
  docId,
  canEdit,
}: {
  accountId: string;
  workspaceId: string;
  docId: string;
  /** The person may edit the doc's body now. */
  canEdit: boolean;
}): DocMediaController {
  const [lightbox, setLightbox] = useState<DocImageViewInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const doc = useMemo(() => ({ accountId, workspaceId, docId }), [accountId, workspaceId, docId]);
  const previews = useMemo(
    () => createLinkPreviewCache(() => window.zeke.listDocLinkPreviews(doc)),
    [doc],
  );

  // Images on their way to a Save dialog: a second press opens no second dialog.
  const saving = useRef(new Set<string>());
  const saveImage = useCallback(
    async (image: DocImageViewInfo): Promise<DocImageSaveOutcome> => {
      if (saving.current.has(image.imageId)) {
        return { kind: "canceled" };
      }
      saving.current.add(image.imageId);
      try {
        const answer = await window.zeke.saveDocImage({
          ...doc,
          imageId: image.imageId,
          ...(image.caption.trim() === "" ? {} : { suggestedName: image.caption }),
        });
        if (answer.status === "error") {
          return { kind: "failed", message: answer.message };
        }
        return answer.value === "saved" ? { kind: "saved" } : { kind: "canceled" };
      } catch {
        return { kind: "failed", message: failedSentence };
      } finally {
        saving.current.delete(image.imageId);
      }
    },
    [doc],
  );
  const copyImage = useCallback(async (image: DocImageViewInfo): Promise<string | null> => {
    const element = docImageElementOf(image.blockId);
    await nextFrame();
    if (element === null || !element.isConnected) {
      console.error(copyFailedLog);
      return notCopiedSentence;
    }
    const copied = await copyImageOnScreen(
      element,
      (x, y) => window.zeke.copyImageAt(x, y),
      copyFailedLog,
    );
    return copied ? null : notCopiedSentence;
  }, []);

  const readOnlyImageAdapter = useMemo<DocImageAdapter>(
    () => ({
      imageSrc: (imageId) => docImageUrl({ ...doc, imageId }),
      onOpenLightbox: (image) => setLightbox(image),
      onDownloadImage: (image) => {
        void saveImage(image).then((outcome) => {
          setNotice(outcome.kind === "failed" ? outcome.message : null);
        });
      },
      onCopyImage: (image) => {
        void copyImage(image).then(setNotice);
      },
    }),
    [doc, saveImage, copyImage],
  );

  const imageAdapter = useMemo<DocImageAdapter>(
    () =>
      canEdit
        ? {
            ...readOnlyImageAdapter,
            uploadImage: async (file, { signal }): Promise<UploadedDocImage> => {
              if (signal.aborted) throw abortError();
              const answer = await window.zeke.uploadDocImage({ ...doc, bytes: file.bytes });
              // Main cannot take an upload back; a cancelled one's answer is dropped.
              if (signal.aborted) throw abortError();
              if (answer.status === "error") throw new Error(answer.message);
              const { image } = answer.value;
              return { id: image.id, width: image.width, height: image.height };
            },
            pickImages: async (options) => {
              const answer = await window.zeke.pickDocImages({
                multiple: options?.multiple !== false,
              });
              if (answer.status === "error") {
                setNotice(answer.message);
                return [];
              }
              if (answer.value.notice !== null) {
                setNotice(answer.value.notice);
              }
              return answer.value.images;
            },
          }
        : readOnlyImageAdapter,
    [canEdit, doc, readOnlyImageAdapter],
  );

  const readOnlyLinkPreviewAdapter = useMemo<DocLinkPreviewAdapter>(
    () => ({
      readLinkPreview: (url) => previews.read(url),
      getCachedPreview: (url) => previews.cached(url),
      pictureSrc: (pageId, picture) => docLinkPreviewPictureUrl({ ...doc, pageId, picture }),
    }),
    [doc, previews],
  );

  const linkPreviewAdapter = useMemo<DocLinkPreviewAdapter>(
    () =>
      canEdit
        ? {
            ...readOnlyLinkPreviewAdapter,
            resolveLinkPreview: async (url) => {
              const answer = await window.zeke.resolveDocLinkPreview({ ...doc, url });
              if (answer.status === "error" || answer.value === null) {
                return null;
              }
              const preview = previewData(answer.value.preview);
              previews.put(preview);
              return preview;
            },
          }
        : readOnlyLinkPreviewAdapter,
    [canEdit, doc, previews, readOnlyLinkPreviewAdapter],
  );

  return {
    imageAdapter,
    linkPreviewAdapter,
    readOnlyImageAdapter,
    readOnlyLinkPreviewAdapter,
    lightbox,
    closeLightbox: useCallback(() => setLightbox(null), []),
    saveImage,
    notice,
    clearNotice: useCallback(() => setNotice(null), []),
  };
}
