import { Schema } from "effect";
import { DocId } from "./Docs.ts";
import { docImageContentTypes, docImageMaxBytes, docImageMaxSide } from "./docImageRules.ts";
import {
  docImagePath,
  docImagesPath,
  docLinkPreviewPicturePath,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  publicDocImagePath,
  publicDocLinkPreviewPicturePath,
} from "./docUrls.ts";
import {
  linkPreviewDescriptionMaxUnits,
  linkPreviewImageMaxSide,
  linkPreviewSiteNameMaxUnits,
  linkPreviewTitleMaxUnits,
} from "./linkPreviewRules.ts";
import { linkUrlMaxLength } from "./messageLinks.ts";

/**
 * The wire contracts of a doc's images and link previews. The limits are
 * in `docImageRules.ts` and `docLinkPreviewRules.ts`, the addresses in
 * `docUrls.ts`. The doc's text holds only an image's or a page's id (and
 * how the block is drawn); the bytes and the page's texts come from these
 * routes, each of which checks the person may open the doc.
 */

export {
  docImagePath,
  docImagesPath,
  docLinkPreviewPicturePath,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  publicDocImagePath,
  publicDocLinkPreviewPicturePath,
};

/** A doc image's id: a uuid. */
export const DocImageId = Schema.String.check(Schema.isUUID());

export type DocImageId = typeof DocImageId.Type;

const ImageSide = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(docImageMaxSide),
);

/**
 * One image of a doc, as stored: its kind, size and sides were read from
 * its bytes by the server, never taken from the app.
 */
export const DocImage = Schema.TaggedStruct("DocImage", {
  id: DocImageId,
  docId: DocId,
  contentType: Schema.Literals(docImageContentTypes),
  size: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(docImageMaxBytes),
  ),
  width: ImageSide,
  height: ImageSide,
});

export type DocImage = typeof DocImage.Type;

/**
 * `POST` {@link docImagesPath}: the image stored, and the doc's stored
 * format now (`docMediaFormatVersion` at least), which the editor's app
 * compares with the format it knows.
 */
export const DocImageUploaded = Schema.TaggedStruct("DocImageUploaded", {
  image: DocImage,
  formatVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export type DocImageUploaded = typeof DocImageUploaded.Type;

/** The image is not one of this doc's: one answer for every case. */
export class DocImageNotFound extends Schema.TaggedError<
  DocImageNotFound,
  { readonly brand: unique symbol }
>()("DocImageNotFound", { message: Schema.String }) {}

/** A page id of a doc's link preview: a uuid. */
export const DocLinkPreviewPageId = Schema.String.check(Schema.isUUID());

export type DocLinkPreviewPageId = typeof DocLinkPreviewPageId.Type;

/** `POST` to {@link docLinkPreviewsResolvePath}: the link to preview, as the doc links it. */
export const ResolveDocLinkPreviewRequest = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(linkUrlMaxLength)),
});

export type ResolveDocLinkPreviewRequest = typeof ResolveDocLinkPreviewRequest.Type;

const PreviewImageSide = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(linkPreviewImageMaxSide),
);

/**
 * A page a doc's preview block names, as a message's preview reads
 * (`LinkPreview` in `LinkPreviews.ts`): the same plain texts and limits,
 * `hasImage` and `hasIcon` for whether its pictures can be tried, the
 * claimed image size for the box's shape only. `state` is `loading` while
 * the server still reads the page, `ready` with something to show, `none`
 * when nothing could be read (the block then shows the plain link).
 */
export const DocLinkPreview = Schema.Struct({
  pageId: DocLinkPreviewPageId,
  url: Schema.String.check(Schema.isMaxLength(linkUrlMaxLength)),
  state: Schema.Literals(["loading", "ready", "none"]),
  siteName: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(linkPreviewSiteNameMaxUnits)),
  ),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(linkPreviewTitleMaxUnits))),
  description: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(linkPreviewDescriptionMaxUnits)),
  ),
  hasImage: Schema.Boolean,
  hasIcon: Schema.Boolean,
  imageWidth: Schema.optionalKey(PreviewImageSide),
  imageHeight: Schema.optionalKey(PreviewImageSide),
});

export type DocLinkPreview = typeof DocLinkPreview.Type;

/**
 * `GET` {@link docLinkPreviewsPath}: every page the doc lists, for anyone
 * who may open it (viewers too); empty while the workspace shows no link
 * previews.
 */
export const DocLinkPreviewList = Schema.TaggedStruct("DocLinkPreviewList", {
  previews: Schema.Array(DocLinkPreview),
});

export type DocLinkPreviewList = typeof DocLinkPreviewList.Type;

/** `POST` {@link docLinkPreviewsResolvePath}: the page, now listed on the doc, and its stored format. */
export const DocLinkPreviewResolved = Schema.TaggedStruct("DocLinkPreviewResolved", {
  preview: DocLinkPreview,
  formatVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export type DocLinkPreviewResolved = typeof DocLinkPreviewResolved.Type;

/** The page is not one this doc lists, or has no such picture: one answer for every case. */
export class DocLinkPreviewNotFound extends Schema.TaggedError<
  DocLinkPreviewNotFound,
  { readonly brand: unique symbol }
>()("DocLinkPreviewNotFound", { message: Schema.String }) {}
