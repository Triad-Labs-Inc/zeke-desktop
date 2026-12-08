import type { WorkspacesView } from "@zeke/shared";
import {
  type WorkspaceIconPicturePlace,
  workspaceIconMaxBytes,
  workspaceIconMaxSide,
} from "@zeke/shared/workspaceIcons";
import { Context, Effect, Layer } from "effect";
import {
  type FetchedPicture,
  makePictureMemory,
  type PictureAnswer,
  pictureKeyOf,
  pictureOfBody,
} from "../pictureMemory/pictureMemory.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * Workspaces' pictures, served to the window's `<img>` through the app's
 * own scheme (`fileProtocol.ts`, the address in `@zeke/shared`'s
 * `workspaceIcons.ts`), kept in a picture memory (`pictureMemory.ts`,
 * whose top says what every such picture shares).
 *
 * - The window never holds a token: this asks the server with the
 *   account's `signed-in` token, by ids and the picture's version only.
 * - Only the picture the account's workspace list names now (the
 *   workspace listed with that `iconVersion`) is served; any other
 *   address answers not found and asks nothing.
 * - Every workspace of a signed-in account keeps its picture, not only
 *   the one on screen: the rail shows them all. A version names one
 *   picture for ever, so a new picture is a new entry, and memory forgets
 *   any picture the lists no longer name (`isListedKey`).
 * - At most `workspaceIconMaxBytes`, and a header of at most
 *   `workspaceIconMaxSide` pixels a side.
 *
 * Never log an id or bytes.
 */

/** The most bytes of pictures kept in memory: 24 MiB. */
export const cacheMaxBytes = 24 * 1024 * 1024;

/** How long a picture the server has not, or refused, is remembered as none: 10 minutes. */
export const noneLifetimeMillis = 10 * 60 * 1000;

const isShown = (width: number, height: number) =>
  width <= workspaceIconMaxSide && height <= workspaceIconMaxSide;

/** Whether an account's list in `view` names the workspace with this picture now. */
const isListed = (view: WorkspacesView, place: WorkspaceIconPicturePlace) =>
  view.accounts.some(
    (account) =>
      account.accountId === place.accountId &&
      account.workspaces.some(
        (workspace) =>
          workspace.id === place.workspaceId && workspace.iconVersion === place.version,
      ),
  );

/**
 * Memory keeps a picture only while a list names it: a new picture, a
 * removed one, a workspace left or deleted, and the old bytes go at once.
 */
const isListedKey = (view: WorkspacesView, key: string) =>
  view.accounts.some((account) =>
    account.workspaces.some(
      (workspace) =>
        workspace.iconVersion !== undefined &&
        pictureKeyOf(
          { accountId: account.accountId, workspaceId: workspace.id },
          String(workspace.iconVersion),
        ) === key,
    ),
  );

export class WorkspaceIconPictures extends Context.Service<
  WorkspaceIconPictures,
  {
    /** The picture at `place` for the window's `<img>` (see the top of this file). */
    readonly serve: (place: WorkspaceIconPicturePlace) => Effect.Effect<PictureAnswer>;
  }
>()("@zeke/desktop/WorkspaceIconPictures") {
  static readonly layer = Layer.effect(
    WorkspaceIconPictures,
    Effect.gen(function* () {
      const workspaces = yield* Workspaces;
      const server = yield* ServerApi;
      const memory = yield* makePictureMemory({
        maxBytes: cacheMaxBytes,
        maxEntries: 500,
        noneLifetimeMillis,
        keepKey: isListedKey,
      });

      const fetchPicture = (place: WorkspaceIconPicturePlace, token: string) =>
        server.readWorkspaceIcon(token, place.workspaceId, place.version).pipe(
          Effect.flatMap((body) => pictureOfBody(body, workspaceIconMaxBytes, isShown)),
          Effect.catchTags({
            WorkspaceIconNotFound: () => Effect.succeed<FetchedPicture>("none"),
            WorkspaceNotFound: () => Effect.succeed<FetchedPicture>("none"),
            WorkspaceActionNotAllowed: () => Effect.succeed<FetchedPicture>("none"),
            InvalidWorkspaceRequest: () => Effect.succeed<FetchedPicture>("none"),
            NotSignedIn: () => Effect.succeed<FetchedPicture>(undefined),
            ServerUnreachable: () => Effect.succeed<FetchedPicture>(undefined),
          }),
        );

      const serve = (place: WorkspaceIconPicturePlace) =>
        Effect.gen(function* () {
          const listed = isListed(yield* workspaces.view, place);
          return yield* memory.serve(place, listed ? String(place.version) : undefined, (token) =>
            fetchPicture(place, token),
          );
        });

      return WorkspaceIconPictures.of({ serve });
    }),
  );
}
