import { slackPictureMaxBytes, slackPictureMaxSide, type SlackPicturePlace } from "@zeke/shared";
import { Context, Effect, Layer } from "effect";
import { Channels } from "../channels/Channels.ts";
import { Messages } from "../messages/Messages.ts";
import {
  type FetchedPicture,
  makePictureMemory,
  type PictureAnswer,
  pictureOfBody,
} from "../pictureMemory/pictureMemory.ts";
import { ServerApi } from "../ServerApi.ts";

/**
 * The Slack pictures of people only in Slack and of Slack apps, served to
 * the window's `<img>` through the app's own scheme (`fileProtocol.ts`,
 * the address in `@zeke/shared`'s `slackPictures.ts`), kept in a picture
 * memory (`pictureMemory.ts`, whose top says what every such picture
 * shares).
 *
 * - The window never holds a Slack address or a token: the server fetches
 *   the picture from Slack's own hosts, and this asks the server with the
 *   account's `signed-in` token, by ids only.
 * - Only the picture of a Slack author of a message the window shows (the
 *   channel on screen or its open thread, `Messages.heldSlackAuthor`) or a
 *   Slack-only person held for the channel/DM on screen
 *   (`Channels.heldSlackPerson`) is served, as only a file of a message on
 *   screen is.
 * - At most `slackPictureMaxBytes`, and a header of at most
 *   `slackPictureMaxSide` pixels a side.
 * - At most {@link cacheMaxBytes} kept; a picture the server has not (or
 *   one refused) is remembered as none for {@link noneLifetimeMillis}, so
 *   rows drawn again do not ask again meanwhile, and a picture added in
 *   Slack or a refusal lifted since shows after it.
 * - The scheme answers every `<img>` with `no-store`, so a row drawn
 *   again asks again: a hit costs one lookup in the author/channel index
 *   (`Messages.heldSlackAuthor` / `Channels.heldSlackPerson`) and one in this
 *   memory, never a copy.
 *
 * Never log an id or bytes.
 */

/** The most bytes of pictures kept in memory: 8 MiB, a few thousand of Slack's 72-pixel pictures. */
export const cacheMaxBytes = 8 * 1024 * 1024;

/** How long a picture the server has not, or refused, is remembered as none: 10 minutes. */
export const noneLifetimeMillis = 10 * 60 * 1000;

const isShown = (width: number, height: number) =>
  width <= slackPictureMaxSide && height <= slackPictureMaxSide;

export class SlackPictures extends Context.Service<
  SlackPictures,
  {
    /** The picture at `place` for the window's `<img>` (see the top of this file). */
    readonly serve: (place: SlackPicturePlace) => Effect.Effect<PictureAnswer>;
  }
>()("@zeke/desktop/SlackPictures") {
  static readonly layer = Layer.effect(
    SlackPictures,
    Effect.gen(function* () {
      const channels = yield* Channels;
      const messages = yield* Messages;
      const server = yield* ServerApi;
      const memory = yield* makePictureMemory({
        maxBytes: cacheMaxBytes,
        maxEntries: 10_000,
        noneLifetimeMillis,
      });

      const fetchPicture = (place: SlackPicturePlace, token: string) =>
        server.readSlackPicture(token, place.workspaceId, place.slackPersonId).pipe(
          Effect.flatMap((body) => pictureOfBody(body, slackPictureMaxBytes, isShown)),
          Effect.catchTags({
            SlackPersonNotFound: () => Effect.succeed<FetchedPicture>("none"),
            WorkspaceNotFound: () => Effect.succeed<FetchedPicture>("none"),
            WorkspaceActionNotAllowed: () => Effect.succeed<FetchedPicture>("none"),
            InvalidWorkspaceRequest: () => Effect.succeed<FetchedPicture>("none"),
            NotSignedIn: () => Effect.succeed<FetchedPicture>(undefined),
            ServerUnreachable: () => Effect.succeed<FetchedPicture>(undefined),
          }),
        );

      const serve = (place: SlackPicturePlace) =>
        Effect.gen(function* () {
          const shown =
            (yield* messages.heldSlackAuthor(
              place.accountId,
              place.workspaceId,
              place.slackPersonId,
            )) ||
            (yield* channels.heldSlackPerson(
              place.accountId,
              place.workspaceId,
              place.slackPersonId,
            ));
          return yield* memory.serve(place, shown ? place.slackPersonId : undefined, (token) =>
            fetchPicture(place, token),
          );
        });

      return SlackPictures.of({ serve });
    }),
  );
}
