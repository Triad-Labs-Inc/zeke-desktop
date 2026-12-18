import {
  DocImageUploaded,
  docImagePath,
  docImagesPath,
  DocLinkPreviewList,
  docLinkPreviewPicturePath,
  DocLinkPreviewResolved,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  ResolveDocLinkPreviewRequest,
} from "@zeke/shared";
import type { LinkPreviewPicture } from "@zeke/shared/linkPreviewRules";
import { Effect, Schema } from "effect";
import { withDesktopDocKinds } from "../../desktopDocKinds.ts";
import {
  docNotAllowed,
  noSuchDoc,
  noSuchDocImage,
  noSuchDocLinkPreview,
  noSuchWorkspace,
  storagePoolFull,
} from "../serverRefusals.ts";
import {
  bearer,
  encodeBody,
  jsonRequest,
  pieceTimeout,
  type ServerApiTransport,
} from "./transport.ts";
import type { DocMediaCallFailure, DocPictureReadFailure, FileBody } from "./types.ts";

const decodeUploaded = Schema.decodeUnknownEffect(DocImageUploaded);
const decodePreviewList = Schema.decodeUnknownEffect(DocLinkPreviewList);
const decodeResolved = Schema.decodeUnknownEffect(DocLinkPreviewResolved);
const encodeResolve = Schema.encodeEffect(ResolveDocLinkPreviewRequest);

/** What a route of a doc's media can refuse with, besides a role on the workspace and a bad request. */
const docRefusals = [noSuchWorkspace, noSuchDoc, docNotAllowed];

/**
 * The routes of a doc's images and link previews
 * (`packages/shared/src/DocMedia.ts`). The server checks the person may
 * open the doc on every call, and only an editor may upload or resolve; a
 * doc they may not see answers `DocNotFound`. The window never holds the
 * token or an address on another site: it names images and pages by id.
 */
export interface DocMediaApi {
  /**
   * Adds an image to the doc from its raw bytes (`application/octet-stream`,
   * the server's CSRF rule for bytes); the server reads its kind and size
   * from them. Editors only.
   */
  uploadDocImage(
    token: string,
    workspaceId: string,
    docId: string,
    bytes: Uint8Array,
  ): Effect.Effect<DocImageUploaded, DocMediaCallFailure>;
  /** Starts reading one image's bytes, as `readFile` does: the headers, with the body still to read. */
  readDocImage(
    token: string,
    workspaceId: string,
    docId: string,
    imageId: string,
  ): Effect.Effect<FileBody, DocPictureReadFailure>;
  /** Starts reading a listed page's image or icon, likewise. */
  readDocLinkPreviewPicture(
    token: string,
    workspaceId: string,
    docId: string,
    pageId: string,
    picture: LinkPreviewPicture,
  ): Effect.Effect<FileBody, DocPictureReadFailure>;
  /** Every page the doc lists, for anyone who may open it; never makes the server read a page. */
  listDocLinkPreviews(
    token: string,
    workspaceId: string,
    docId: string,
  ): Effect.Effect<DocLinkPreviewList, DocMediaCallFailure>;
  /**
   * Has the server read `url`'s page (or find its read) and list it on the
   * doc; editors only. `DocLinkPreviewNotFound` while previews are off.
   */
  resolveDocLinkPreview(
    token: string,
    workspaceId: string,
    docId: string,
    url: string,
  ): Effect.Effect<DocLinkPreviewResolved, DocMediaCallFailure>;
}

export const makeDocMediaApi = ({
  sendReadingRefusals,
  openFileBody,
}: ServerApiTransport): DocMediaApi => ({
  uploadDocImage: (token, workspaceId, docId, bytes) =>
    sendReadingRefusals(
      withDesktopDocKinds(docImagesPath(workspaceId, docId)),
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream", ...bearer(token) },
        body: bytes,
        // Up to `docImageMaxBytes` in one request, as long as a file's piece.
        timeout: pieceTimeout,
      },
      [...docRefusals, storagePoolFull],
      decodeUploaded,
    ),

  readDocImage: (token, workspaceId, docId, imageId) =>
    openFileBody(withDesktopDocKinds(docImagePath(workspaceId, docId, imageId)), token, [
      noSuchWorkspace,
      noSuchDoc,
      noSuchDocImage,
    ]),

  readDocLinkPreviewPicture: (token, workspaceId, docId, pageId, picture) =>
    openFileBody(
      withDesktopDocKinds(docLinkPreviewPicturePath(workspaceId, docId, pageId, picture)),
      token,
      [noSuchWorkspace, noSuchDoc, noSuchDocLinkPreview],
    ),

  listDocLinkPreviews: (token, workspaceId, docId) =>
    sendReadingRefusals(
      withDesktopDocKinds(docLinkPreviewsPath(workspaceId, docId)),
      { method: "GET", headers: bearer(token) },
      docRefusals,
      decodePreviewList,
    ),

  resolveDocLinkPreview: (token, workspaceId, docId, url) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeResolve({ url }));
      return yield* sendReadingRefusals(
        withDesktopDocKinds(docLinkPreviewsResolvePath(workspaceId, docId)),
        // The server reads the page before it answers: as long as a file's step.
        { ...jsonRequest("POST", body, bearer(token)), timeout: "60 seconds" },
        [...docRefusals, noSuchDocLinkPreview],
        decodeResolved,
      );
    }),
});
