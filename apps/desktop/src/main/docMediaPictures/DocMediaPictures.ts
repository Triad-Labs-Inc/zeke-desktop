import {
  type DocImagePlace,
  docImageMaxBytes,
  docImageMaxPixels,
  docImageMaxSide,
} from "@zeke/shared/docImageRules";
import type { DocLinkPreviewPicturePlace } from "@zeke/shared/docLinkPreviewRules";
import { isShownPictureSize, linkPreviewPictureMaxBytes } from "@zeke/shared/linkPreviewPictures";
import { Context, Effect, Layer } from "effect";
import {
  type FetchedPicture,
  makePictureMemory,
  type PictureAnswer,
  pictureOfBody,
  type ShownPicture,
} from "../pictureMemory/pictureMemory.ts";
import type { DocPictureReadFailure, FileBody } from "../ServerApi.ts";
import { ServerApi } from "../ServerApi.ts";

/**
 * A doc's images and its link previews' pictures, served to the window's
 * `<img>` through the app's own scheme (`fileProtocol.ts`, the addresses
 * in `@zeke/shared`'s `docImageRules.ts` and `docLinkPreviewRules.ts`),
 * kept in a picture memory (`pictureMemory.ts`, whose top says what every
 * such picture shares).
 *
 * - The window never holds a token or an address on another site: this
 *   asks the server with the account's `signed-in` token, by ids only, and
 *   the server checks the person may open the doc on every read.
 * - An image's id names one image for ever (a new image is a new id), so
 *   it is kept by its ids. A page's pictures are kept by the page, and go
 *   with the workspace on screen like every other picture.
 * - An image is at most `docImageMaxBytes`, within `docImageMaxSide` a
 *   side and `docImageMaxPixels` in all, as a doc takes; a page's picture
 *   is held to a message preview's limits (`isShownPictureSize`).
 * - At most {@link cacheMaxBytes} kept. A picture refused or not found is
 *   not kept, so Try again (the window's `?attempt=`) asks the server
 *   again.
 *
 * Never log an id or bytes.
 */

/** The most bytes of pictures kept in memory: 96 MiB, a few doc images at their largest. */
export const cacheMaxBytes = 96 * 1024 * 1024;

/**
 * How long one read may take: 2 minutes. A doc image is up to 25 MiB, far
 * more than any other picture the scheme serves.
 */
export const readTimeoutMillis = 120_000;

/** The name memory keeps a doc's image under, in its workspace. */
const imageName = (place: DocImagePlace) => `doc-image/${place.docId}/${place.imageId}`;

const isDocImageShown = (width: number, height: number) =>
  width <= docImageMaxSide && height <= docImageMaxSide && width * height <= docImageMaxPixels;

/** A read checked as `pictureOfBody` does; a refusal is none, a failed connection no answer. */
const checked = (
  read: Effect.Effect<FileBody, DocPictureReadFailure>,
  maxBytes: number,
  isShown: (width: number, height: number) => boolean,
) =>
  read.pipe(
    Effect.flatMap((body) => pictureOfBody(body, maxBytes, isShown)),
    Effect.catchTags({
      DocImageNotFound: () => Effect.succeed<FetchedPicture>("none"),
      DocLinkPreviewNotFound: () => Effect.succeed<FetchedPicture>("none"),
      DocNotFound: () => Effect.succeed<FetchedPicture>("none"),
      WorkspaceNotFound: () => Effect.succeed<FetchedPicture>("none"),
      WorkspaceActionNotAllowed: () => Effect.succeed<FetchedPicture>("none"),
      InvalidWorkspaceRequest: () => Effect.succeed<FetchedPicture>("none"),
      NotSignedIn: () => Effect.succeed<FetchedPicture>(undefined),
      ServerUnreachable: () => Effect.succeed<FetchedPicture>(undefined),
    }),
  );

export class DocMediaPictures extends Context.Service<
  DocMediaPictures,
  {
    /** The image at `place` for the window's `<img>` (see the top of this file). */
    readonly serveImage: (place: DocImagePlace) => Effect.Effect<PictureAnswer>;
    /** The link preview picture at `place`, likewise. */
    readonly serveLinkPreviewPicture: (
      place: DocLinkPreviewPicturePlace,
    ) => Effect.Effect<PictureAnswer>;
    /**
     * The image at `place` only when memory holds its bytes now, else
     * `undefined`; never asks the server.
     */
    readonly keptImage: (place: DocImagePlace) => Effect.Effect<ShownPicture | undefined>;
  }
>()("@zeke/desktop/DocMediaPictures") {
  static readonly layer = Layer.effect(
    DocMediaPictures,
    Effect.gen(function* () {
      const server = yield* ServerApi;
      const memory = yield* makePictureMemory({
        maxBytes: cacheMaxBytes,
        maxEntries: 1_000,
        noneLifetimeMillis: undefined,
        readTimeoutMillis,
      });

      const serveImage = (place: DocImagePlace) =>
        memory.serve(place, imageName(place), (token) =>
          checked(
            server.readDocImage(token, place.workspaceId, place.docId, place.imageId),
            docImageMaxBytes,
            isDocImageShown,
          ),
        );

      const serveLinkPreviewPicture = (place: DocLinkPreviewPicturePlace) =>
        memory.serve(
          place,
          `doc-link-preview/${place.docId}/${place.pageId}/${place.picture}`,
          (token) =>
            checked(
              server.readDocLinkPreviewPicture(
                token,
                place.workspaceId,
                place.docId,
                place.pageId,
                place.picture,
              ),
              linkPreviewPictureMaxBytes(place.picture),
              (width, height) => isShownPictureSize(place.picture, width, height),
            ),
        );

      const keptImage = (place: DocImagePlace) => memory.kept(place, imageName(place));

      return DocMediaPictures.of({ serveImage, serveLinkPreviewPicture, keptImage });
    }),
  );
}
