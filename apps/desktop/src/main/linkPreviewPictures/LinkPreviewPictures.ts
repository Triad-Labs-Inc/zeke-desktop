import {
  isShownPictureSize,
  linkPreviewPictureMaxBytes,
  type LinkPreviewPicturePlace,
} from "@zeke/shared/linkPreviewPictures";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { detectFileKind, type FileKind } from "@zeke/shared/messageFileRules";
import type { LinkPreviewPicture } from "@zeke/shared/linkPreviewRules";
import { Context, Deferred, Effect, Layer } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { Messages } from "../messages/Messages.ts";
import { type FileBody, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * The pictures of link previews (a page's image, a site's icon), served to
 * the window's `<img>` through the app's own scheme (`fileProtocol.ts`,
 * the address in `@zeke/shared/linkPreviewPictures`), as `SlackPictures`
 * serves Slack people's.
 *
 * - The window never holds a page's address, a picture's or a token: the
 *   server fetched the page and fetches the picture, and this asks the
 *   server with the account's `signed-in` token, by ids only.
 * - Only a picture of a card the window draws (a `ready` preview that says
 *   it has one, of a message of the channel on screen or its open thread,
 *   `Messages.heldLinkPreview`) is served.
 * - Nothing the server sends reaches the window before it is bounded: at
 *   most `linkPreviewPictureMaxBytes` (the server's own limits), one of
 *   the four image kinds by its first bytes with the `content-type`
 *   agreeing, and its own header (`imageSizeOf`) within
 *   `isShownPictureSize` (4 megapixels for an image, 512 pixels a side for
 *   an icon), checked before the window decodes anything.
 * - Kept in memory only, never on the disk: at most {@link cacheMaxBytes},
 *   the least recently used out, keyed by the place and the preview's link
 *   (an edit can give a position another link). A picture refused or not
 *   found is not kept, so Try again (the window's `?attempt=`) asks the
 *   server again; the server keeps its own cache and the reader's limit.
 *   Only the workspace on screen keeps any, and an account signed out or
 *   no longer confirmed keeps none. One request per picture at a time,
 *   however many cards ask.
 *
 * Never log an id, a link or bytes.
 */

/** The most bytes of pictures kept in memory: 24 MiB. */
export const cacheMaxBytes = 24 * 1024 * 1024;

/** The most pictures kept. */
const cacheMaxEntries = 2_000;

/** What the scheme answers for one picture. */
export type LinkPreviewPictureAnswer =
  | { readonly status: "ok"; readonly kind: FileKind; readonly bytes: Uint8Array }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" };

type Kept = { readonly kind: FileKind; readonly bytes: Uint8Array };

const notFound: LinkPreviewPictureAnswer = { status: "not-found" };
const unavailable: LinkPreviewPictureAnswer = { status: "unavailable" };

const keyOf = (place: LinkPreviewPicturePlace, link: string) =>
  `${place.accountId}/${place.workspaceId}/${place.channelId}/${place.messageId}/${String(place.position)}/${place.picture} ${link}`;

/** The account and workspace part of a {@link keyOf} key, ending with its slash. */
const workspacePrefixOf = (accountId: string, workspaceId: string) =>
  `${accountId}/${workspaceId}/`;

/** Reads the whole body, at most `maxBytes`, or `undefined` past it or short of its length. */
const readBody = (body: FileBody, maxBytes: number) =>
  Effect.tryPromise({
    try: async () => {
      if (body.size !== undefined && (body.size === 0 || body.size > maxBytes)) {
        body.cancel();
        return undefined;
      }
      const reader = body.body.getReader();
      const chunks: Array<Uint8Array> = [];
      let received = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        received += chunk.value.length;
        if (received > maxBytes) {
          await reader.cancel();
          return undefined;
        }
        chunks.push(chunk.value);
      }
      if (received === 0 || (body.size !== undefined && received !== body.size)) {
        return undefined;
      }
      const bytes = new Uint8Array(received);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
      return bytes;
    },
    catch: () => "broken" as const,
  });

/**
 * The picture Zeke may hand the window, or `undefined`: of one of the four
 * kinds by its bytes, agreeing with the `content-type`, with a header
 * whose size `isShownPictureSize` allows for `picture`.
 */
export const shownPictureOf = (
  picture: LinkPreviewPicture,
  kind: FileKind | null,
  bytes: Uint8Array,
): Kept | undefined => {
  const detected = detectFileKind(bytes);
  const size = imageSizeOf(bytes);
  return detected !== null &&
    detected === kind &&
    size !== null &&
    isShownPictureSize(picture, size.width, size.height)
    ? { kind: detected, bytes }
    : undefined;
};

export class LinkPreviewPictures extends Context.Service<
  LinkPreviewPictures,
  {
    /** The picture at `place` for the window's `<img>` (see the top of this file). */
    readonly serve: (place: LinkPreviewPicturePlace) => Effect.Effect<LinkPreviewPictureAnswer>;
  }
>()("@zeke/desktop/LinkPreviewPictures") {
  static readonly layer = Layer.effect(
    LinkPreviewPictures,
    Effect.gen(function* () {
      const accounts = yield* Accounts;
      const messages = yield* Messages;
      const server = yield* ServerApi;
      const workspaces = yield* Workspaces;
      // Insertion order is use order: a read moves its entry to the end.
      // Changed only in synchronous steps, so no fiber sees it half done.
      const kept = new Map<string, Kept>();
      let keptBytes = 0;
      const reading = new Map<string, Deferred.Deferred<LinkPreviewPictureAnswer>>();

      const forget = (key: string) => {
        const entry = kept.get(key);
        if (entry !== undefined) {
          kept.delete(key);
          keptBytes -= entry.bytes.length;
        }
      };

      /** Forgets every picture `keeps` says no to. */
      const forgetUnless = (keeps: (key: string) => boolean) => {
        // Deleting the entry just reached is safe while a Map is walked.
        for (const key of kept.keys()) {
          if (!keeps(key)) {
            forget(key);
          }
        }
      };

      const keep = (key: string, entry: Kept) => {
        forget(key);
        kept.set(key, entry);
        keptBytes += entry.bytes.length;
        for (const oldKey of kept.keys()) {
          if (keptBytes <= cacheMaxBytes && kept.size <= cacheMaxEntries) {
            break;
          }
          forget(oldKey);
        }
      };

      /** Whether `place`'s account is signed in and its workspace on screen. */
      const stillWanted = (place: LinkPreviewPicturePlace) =>
        Effect.gen(function* () {
          const { selected } = yield* workspaces.view;
          const sessions = yield* accounts.signedInSessions;
          return (
            selected !== null &&
            selected.accountId === place.accountId &&
            selected.workspaceId === place.workspaceId &&
            sessions.some((session) => session.accountId === place.accountId)
          );
        });

      // Only the workspace on screen keeps pictures. Run inside every
      // change, so nothing here waits.
      yield* workspaces.follow(
        Effect.gen(function* () {
          const { selected } = yield* workspaces.view;
          const prefix =
            selected === null ? null : workspacePrefixOf(selected.accountId, selected.workspaceId);
          forgetUnless((key) => prefix !== null && key.startsWith(prefix));
        }),
      );
      // An account signed out, removed or no longer confirmed keeps none.
      yield* accounts.follow(
        Effect.gen(function* () {
          const signedIn = (yield* accounts.signedInSessions).map(
            (session) => `${session.accountId}/`,
          );
          forgetUnless((key) => signedIn.some((prefix) => key.startsWith(prefix)));
        }),
      );

      /** The picture from the server: kept, `"none"` for no picture to give, `undefined` for no answer. */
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
              readBody(body, linkPreviewPictureMaxBytes(place.picture)).pipe(
                Effect.map(
                  (bytes): Kept | "none" | "broken" =>
                    (bytes === undefined
                      ? undefined
                      : shownPictureOf(place.picture, body.kind, bytes)) ?? "none",
                ),
                Effect.catch(() => Effect.succeed("broken" as const)),
              ),
            ),
            Effect.map((read) => (read === "broken" ? undefined : read)),
            Effect.catchTags({
              FileNotFound: () => Effect.succeed("none" as const),
              ChannelNotFound: () => Effect.succeed("none" as const),
              WorkspaceNotFound: () => Effect.succeed("none" as const),
              WorkspaceActionNotAllowed: () => Effect.succeed("none" as const),
              InvalidWorkspaceRequest: () => Effect.succeed("none" as const),
              NotSignedIn: () => Effect.succeed(undefined),
              ServerUnreachable: () => Effect.succeed(undefined),
            }),
          );

      const serve = (place: LinkPreviewPicturePlace): Effect.Effect<LinkPreviewPictureAnswer> =>
        Effect.gen(function* () {
          const link = yield* messages.heldLinkPreview(place);
          if (link === undefined) {
            return notFound;
          }
          const session = (yield* accounts.signedInSessions).find(
            (candidate) => candidate.accountId === place.accountId,
          );
          if (session === undefined) {
            return unavailable;
          }
          const key = keyOf(place, link);
          const entry = kept.get(key);
          if (entry !== undefined) {
            kept.delete(key);
            kept.set(key, entry);
            return { status: "ok", kind: entry.kind, bytes: entry.bytes };
          }
          const waiting = reading.get(key);
          if (waiting !== undefined) {
            return yield* Deferred.await(waiting);
          }
          const done = yield* Deferred.make<LinkPreviewPictureAnswer>();
          reading.set(key, done);
          return yield* Effect.gen(function* () {
            const read = yield* fetchPicture(place, session.token);
            const answer: LinkPreviewPictureAnswer =
              read === undefined
                ? unavailable
                : read === "none"
                  ? notFound
                  : { status: "ok", kind: read.kind, bytes: read.bytes };
            // Kept only while it is still wanted: the account signed in
            // and the workspace on screen, as when it was asked.
            if (read !== undefined && read !== "none" && (yield* stillWanted(place))) {
              keep(key, read);
            }
            yield* Deferred.succeed(done, answer);
            return answer;
          }).pipe(
            // Whatever stopped the read, the cards waiting on it get an answer.
            Effect.ensuring(
              Deferred.succeed(done, unavailable).pipe(
                Effect.andThen(Effect.sync(() => reading.delete(key))),
              ),
            ),
          );
        });

      return LinkPreviewPictures.of({ serve });
    }),
  );
}
