import type { DocAccessRole } from "@zeke/shared/docRules";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import type { ImageUploadController } from "./imageUploads.ts";
import type {
  DocBlockCommentTarget,
  DocImageAdapter,
  DocLinkPreviewAdapter,
  DocLinkPreviewPicture,
} from "./mediaTypes.ts";

/**
 * What the media node views read from DocEditor's props. Node views are
 * portalled inside `EditorContent`, so React context reaches them: a new
 * mode or comment list renders the images and previews, while typing
 * renders nothing, as before.
 */
export interface DocMediaEnvironment {
  readonly mode: DocAccessRole;
  /** Whether comments show at all: never for a viewer. */
  readonly showComments: boolean;
  readonly showImageToolbar: boolean;
  readonly imageAdapter: DocImageAdapter | undefined;
  readonly linkPreviewAdapter: DocLinkPreviewAdapter | undefined;
  readonly openBlockComments: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly activeCommentId: string | null;
  readonly draftCommentBlockId: string | null;
  readonly onSelectComment: ((commentId: string) => void) | undefined;
  readonly onRequestBlockComment: ((target: DocBlockCommentTarget) => void) | undefined;
  readonly onOpenLink: ((href: string) => void) | undefined;
  readonly uploads: ImageUploadController | null;
}

export const noOpenBlockComments: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

const noMedia: DocMediaEnvironment = {
  mode: "view",
  showComments: false,
  showImageToolbar: true,
  imageAdapter: undefined,
  linkPreviewAdapter: undefined,
  openBlockComments: noOpenBlockComments,
  activeCommentId: null,
  draftCommentBlockId: null,
  onSelectComment: undefined,
  onRequestBlockComment: undefined,
  onOpenLink: undefined,
  uploads: null,
};

export const DocMediaContext = createContext<DocMediaEnvironment>(noMedia);

export const useDocMedia = (): DocMediaEnvironment => useContext(DocMediaContext);

const noSubscription = () => () => {};

/** `imageAdapter.imageSrc(imageId)`, read again whenever the adapter says it changed. */
export const useImageSrc = (adapter: DocImageAdapter | undefined, imageId: string) => {
  const subscribe = useCallback(
    (onChange: () => void) => adapter?.subscribeImageSrc?.(imageId, onChange) ?? noSubscription(),
    [adapter, imageId],
  );
  const read = useCallback(
    () => (imageId === "" ? null : (adapter?.imageSrc(imageId) ?? null)),
    [adapter, imageId],
  );
  return useSyncExternalStore(subscribe, read, read);
};

/** One of a link preview's pictures, read again whenever the adapter says it changed. */
export const usePictureSrc = (
  adapter: DocLinkPreviewAdapter | undefined,
  pageId: string | null,
  picture: DocLinkPreviewPicture,
  wanted: boolean,
) => {
  const subscribe = useCallback(
    (onChange: () => void) =>
      pageId === null || !wanted
        ? noSubscription()
        : (adapter?.subscribePictureSrc?.(pageId, picture, onChange) ?? noSubscription()),
    [adapter, pageId, picture, wanted],
  );
  const read = useCallback(
    () => (pageId === null || !wanted ? null : (adapter?.pictureSrc(pageId, picture) ?? null)),
    [adapter, pageId, picture, wanted],
  );
  return useSyncExternalStore(subscribe, read, read);
};
