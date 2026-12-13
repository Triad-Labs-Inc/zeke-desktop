import type { DocImageAlignment } from "@zeke/shared/docImageRules";

/**
 * What the app hands the editor for images and link previews. The editor
 * never fetches anything itself: the desktop window answers these through
 * its main process, the iPhone's page through its native bridge. Each
 * callback that may be left out only removes the control it backs.
 */

/** An image's bytes, picked, pasted or dropped, before it is uploaded. */
export interface DocImageUploadFile {
  readonly bytes: Uint8Array;
  readonly name?: string;
  readonly contentType?: string;
}

/** The server's answer for an uploaded image: its id and the sides it read from the bytes. */
export interface UploadedDocImage {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface DocImageUploadOptions {
  /** Aborted when the person cancels, the placeholder goes, or the editor unmounts. */
  readonly signal: AbortSignal;
  /** Called with how much has gone, from 0 to 1, when the uploader knows. */
  readonly onProgress?: (fraction: number) => void;
}

/** One image block as it is drawn now, for the app's own viewer, menus and sheets. */
export interface DocImageViewInfo {
  readonly blockId: string;
  readonly imageId: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly widthPercent: number | null;
  readonly align: DocImageAlignment;
  readonly caption: string;
  readonly alt: string;
  /** Open comments on the block; always 0 for someone who may not see comments. */
  readonly openCommentCount: number;
}

/** What may change on an image block in place (Replace changes its image). */
export interface DocImageEditableAttrs {
  /** A whole percent from 20 to 100 of the text's width, or `null` for its natural width. */
  readonly widthPercent: number | null;
  readonly align: DocImageAlignment;
  readonly caption: string;
  readonly alt: string;
}

export interface DocImageAdapter {
  /** The address to draw `imageId` from, or `null` while it is not known yet. */
  readonly imageSrc: (imageId: string) => string | null;
  /** Tells the editor `imageSrc(imageId)` may answer differently now (a `data:` address arrived). */
  readonly subscribeImageSrc?: (imageId: string, onChange: () => void) => () => void;
  /** Uploads one image to the doc. Without it, nothing offers to add or replace images. */
  readonly uploadImage?: (
    file: DocImageUploadFile,
    options: DocImageUploadOptions,
  ) => Promise<UploadedDocImage>;
  /**
   * The app's own picker; without it, the editor opens a file input.
   * `multiple` is `false` when only one image is wanted (Replace).
   */
  readonly pickImages?: (options?: {
    readonly multiple?: boolean;
  }) => Promise<ReadonlyArray<DocImageUploadFile>>;
  readonly onOpenLightbox?: (image: DocImageViewInfo) => void;
  readonly onDownloadImage?: (image: DocImageViewInfo) => void;
  readonly onCopyImage?: (image: DocImageViewInfo) => void;
  /** Called on a tap when the floating toolbar is off (`showImageToolbar={false}`). */
  readonly onTapImage?: (image: DocImageViewInfo) => void;
}

/**
 * A link's preview as the server answered it (`DocLinkPreview` in
 * `@zeke/shared`): `loading` while the server still reads the page,
 * `ready` with something to show, `none` when nothing could be read.
 */
export interface DocLinkPreviewData {
  readonly pageId: string;
  readonly url: string;
  readonly state: "loading" | "ready" | "none";
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly hasImage: boolean;
  readonly hasIcon: boolean;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}

export type DocLinkPreviewPicture = "image" | "icon";

export interface DocLinkPreviewAdapter {
  /**
   * The preview the server already has for `url`, for anyone who may open
   * the doc; it never makes the server read the page. `null` when previews
   * are off or there is none.
   */
  readonly readLinkPreview: (url: string) => Promise<DocLinkPreviewData | null>;
  /**
   * Has the server read `url` now and keep its preview with the doc: only
   * for an editor's own pasted link. Without it, a pasted link gets no card.
   */
  readonly resolveLinkPreview?: (url: string) => Promise<DocLinkPreviewData | null>;
  /** A preview already at hand, read before anything is asked. */
  readonly getCachedPreview?: (url: string) => DocLinkPreviewData | undefined;
  /** The address to draw one of a page's pictures from, or `null` while it is not known. */
  readonly pictureSrc: (pageId: string, picture: DocLinkPreviewPicture) => string | null;
  readonly subscribePictureSrc?: (
    pageId: string,
    picture: DocLinkPreviewPicture,
    onChange: () => void,
  ) => () => void;
}

/** A whole block someone asked to comment on (an image), with the words the comment quotes. */
export interface DocBlockCommentTarget {
  readonly blockId: string;
  readonly quote: string;
}
