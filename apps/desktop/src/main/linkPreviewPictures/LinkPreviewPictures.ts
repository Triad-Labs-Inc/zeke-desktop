import {
  isShownPictureSize,
  linkPreviewPictureMaxBytes,
  type LinkPreviewPicturePlace,
} from "@zeke/shared/linkPreviewPictures";
import { Context, Effect, Layer } from "effect";
import { Messages } from "../messages/Messages.ts";
import {
  type FetchedPicture,
  makePictureMemory,
  type PictureAnswer,
  pictureOfBody,
} from "../pictureMemory/pictureMemory.ts";
import { ServerApi } from "../ServerApi.ts";

/**
 * The pictures of link previews (a page's image, a site's icon), served to
 * the window's `<img>` through the app's own scheme (`fileProtocol.ts`,
 * the address in `@zeke/shared/linkPreviewPictures`), kept in a picture
 * memory (`pictureMemory.ts`, whose top says what every such picture
 * shares), as `SlackPictures` serves Slack people's.
 *
 * - The window never holds a page's address, a picture's or a token: the
 *   server fetched the page and fetches the picture, and this asks the
 *   server with the account's `signed-in` token, by ids only.
 * - Only a picture of a card the window draws (a `ready` preview that says
 *   it has one, of a message of the channel on screen or its open thread,
 *   `Messages.heldLinkPreview`) is served, named by the place, the
 *   preview's link and the message's change, so a page read again (which
 *   stamps the message) is never answered from an older picture.
 * - At most `linkPreviewPictureMaxBytes` (the server's own limits), and a
 *   header within `isShownPictureSize` (4 megapixels for an image, 512
 *   pixels a side for an icon).
 * - At most {@link cacheMaxBytes} kept. A picture refused or not found is
 *   not kept, so Try again (the window's `?attempt=`) asks the server
 *   again; the server keeps its own cache and the reader's limit.
 *
 * Never log an id, a link or bytes.
 */

/** The most bytes of pictures kept in memory: 24 MiB. */
export const cacheMaxBytes = 24 * 1024 * 1024;

export class LinkPreviewPictures extends Context.Service<
  LinkPreviewPictures,
  {
    /** The picture at `place` for the window's `<img>` (see the top of this file). */
    readonly serve: (place: LinkPreviewPicturePlace) => Effect.Effect<PictureAnswer>;
  }
>()("@zeke/desktop/LinkPreviewPictures") {
  static readonly layer = Layer.effect(
    LinkPreviewPictures,
    Effect.gen(function* () {
      const messages = yield* Messages;
      const server = yield* ServerApi;
      const memory = yield* makePictureMemory({
        maxBytes: cacheMaxBytes,
        maxEntries: 2_000,
        noneLifetimeMillis: undefined,
      });

      const fetchPicture = (place: LinkPreviewPicturePlace, token: string) =>
        server
          .readLinkPreviewPicture(
            token,
            place.workspaceId,
            place.channelId,
            place.messageId,
            place.position,
            place.picture,
          )
          .pipe(
            Effect.flatMap((body) =>
              pictureOfBody(body, linkPreviewPictureMaxBytes(place.picture), (width, height) =>
                isShownPictureSize(place.picture, width, height),
              ),
            ),
            Effect.catchTags({
              FileNotFound: () => Effect.succeed<FetchedPicture>("none"),
              ChannelNotFound: () => Effect.succeed<FetchedPicture>("none"),
              WorkspaceNotFound: () => Effect.succeed<FetchedPicture>("none"),
              WorkspaceActionNotAllowed: () => Effect.succeed<FetchedPicture>("none"),
              InvalidWorkspaceRequest: () => Effect.succeed<FetchedPicture>("none"),
              NotSignedIn: () => Effect.succeed<FetchedPicture>(undefined),
              ServerUnreachable: () => Effect.succeed<FetchedPicture>(undefined),
            }),
          );

      const serve = (place: LinkPreviewPicturePlace) =>
        Effect.gen(function* () {
          const held = yield* messages.heldLinkPreview(place);
          const name =
            held === undefined
              ? undefined
              : `${place.channelId}/${place.messageId}/${String(place.position)}/${place.picture} ${String(held.change)} ${held.url}`;
          return yield* memory.serve(place, name, (token) => fetchPicture(place, token));
        });

      return LinkPreviewPictures.of({ serve });
    }),
  );
}
