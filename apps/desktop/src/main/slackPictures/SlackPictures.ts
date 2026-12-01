import { slackPictureMaxBytes, slackPictureMaxSide, type SlackPicturePlace } from "@zeke/shared";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { detectFileKind, type FileKind } from "@zeke/shared/messageFileRules";
import { Clock, Context, Deferred, Effect, Layer } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { Messages } from "../messages/Messages.ts";
import { type FileBody, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * The Slack pictures of people only in Slack and of Slack apps, served to
 * the window's `<img>` through the app's own scheme (`fileProtocol.ts`,
 * the address in `@zeke/shared`'s `slackPictures.ts`).
 *
 * - The window never holds a Slack address or a token: the server fetches
 *   the picture from Slack's own hosts, and this asks the server with the
 *   account's `signed-in` token, by ids only.
 * - Only the picture of a Slack author of a message the window shows (the
 *   channel on screen or its open thread, `Messages.heldSlackAuthor`) is
 *   served, as only a file of a message on screen is.
 * - Nothing the server sends reaches the window before it is bounded: at
 *   most `slackPictureMaxBytes`, one of the four image kinds by its first
 *   bytes (and the `content-type` agreeing), and its own header saying at
 *   most `slackPictureMaxSide` pixels a side (`imageSizeOf`), checked
 *   before the window decodes anything.
 * - Kept in memory only: at most {@link cacheMaxBytes} of pictures, the
 *   least recently used out, and a picture the server has not (or one
 *   refused) remembered as none for {@link noneLifetimeMillis}, so rows
 *   drawn again do not ask again meanwhile, and a picture added in Slack
 *   or a refusal lifted since shows after it; a failure of the connection
 *   is not remembered. Only the workspace on screen keeps any: what is
 *   kept goes when another is selected or it is left, and with the
 *   account when it signs out (or is no longer confirmed). One request
 *   per picture at a time, however many rows ask.
 * - The scheme answers every `<img>` with `no-store`, so a row drawn
 *   again asks again: a hit costs one lookup in the author index
 *   (`Messages.heldSlackAuthor`) and one in this memory, never a copy.
 *
 * Never log an id or bytes.
 */

/** The most bytes of pictures kept in memory: 8 MiB, a few thousand of Slack's 72-pixel pictures. */
export const cacheMaxBytes = 8 * 1024 * 1024;

/** The most pictures kept, nones included. */
const cacheMaxEntries = 10_000;

/** How long a picture the server has not, or refused, is remembered as none: 10 minutes. */
export const noneLifetimeMillis = 10 * 60 * 1000;

/** What the scheme answers for one picture. */
export type SlackPictureAnswer =
  | { readonly status: "ok"; readonly kind: FileKind; readonly bytes: Uint8Array }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" };

type Kept = { readonly kind: FileKind; readonly bytes: Uint8Array } | "none";

/** What memory holds for a picture: a none with when it stops counting. */
type Entry =
  | { readonly kind: FileKind; readonly bytes: Uint8Array }
  | { readonly none: true; readonly until: number };

const notFound: SlackPictureAnswer = { status: "not-found" };
const unavailable: SlackPictureAnswer = { status: "unavailable" };

const answerOf = (entry: Kept): SlackPictureAnswer =>
  entry === "none" ? notFound : { status: "ok", kind: entry.kind, bytes: entry.bytes };

const keyOf = (place: SlackPicturePlace) =>
  `${place.accountId}/${place.workspaceId}/${place.slackPersonId}`;

/** The account and workspace part of a {@link keyOf} key, ending with its slash. */
const workspacePrefixOf = (accountId: string, workspaceId: string) =>
  `${accountId}/${workspaceId}/`;

/** Reads the whole body, at most `slackPictureMaxBytes`, or `undefined` past it or short of its length. */
const readBody = (body: FileBody) =>
  Effect.tryPromise({
    try: async () => {
      if (body.size !== undefined && (body.size === 0 || body.size > slackPictureMaxBytes)) {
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
        if (received > slackPictureMaxBytes) {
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
 * The picture Zeke may hand the window, or `none`: of one of the four
 * kinds by its bytes, agreeing with the `content-type`, and a header that
 * says at most {@link slackPictureMaxSide} pixels a side.
 */
export const keptPictureOf = (kind: FileKind | null, bytes: Uint8Array): Kept => {
  const detected = detectFileKind(bytes);
  const size = imageSizeOf(bytes);
  return detected !== null &&
    detected === kind &&
    size !== null &&
    size.width <= slackPictureMaxSide &&
    size.height <= slackPictureMaxSide
    ? { kind: detected, bytes }
    : "none";
};

export class SlackPictures extends Context.Service<
  SlackPictures,
  {
    /** The picture at `place` for the window's `<img>` (see the top of this file). */
    readonly serve: (place: SlackPicturePlace) => Effect.Effect<SlackPictureAnswer>;
  }
>()("@zeke/desktop/SlackPictures") {
  static readonly layer = Layer.effect(
    SlackPictures,
    Effect.gen(function* () {
      const accounts = yield* Accounts;
      const messages = yield* Messages;
      const server = yield* ServerApi;
      const workspaces = yield* Workspaces;
      // Insertion order is use order: a read moves its entry to the end.
      // Changed only in synchronous steps, so no fiber sees it half done.
      const kept = new Map<string, Entry>();
      let keptBytes = 0;
      const reading = new Map<string, Deferred.Deferred<SlackPictureAnswer>>();

      const sizeOf = (entry: Entry) => ("bytes" in entry ? entry.bytes.length : 0);

      const forget = (key: string) => {
        const entry = kept.get(key);
        if (entry !== undefined) {
          kept.delete(key);
          keptBytes -= sizeOf(entry);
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

      const keep = (key: string, entry: Kept) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          forget(key);
          const stored: Entry =
            entry === "none" ? { none: true, until: now + noneLifetimeMillis } : entry;
          kept.set(key, stored);
          keptBytes += sizeOf(stored);
          for (const oldKey of kept.keys()) {
            if (keptBytes <= cacheMaxBytes && kept.size <= cacheMaxEntries) {
              break;
            }
            forget(oldKey);
          }
        });

      /** What memory holds for `key`, moved to the end as just used; a none past its time is forgotten. */
      const keptFor = (key: string) =>
        Effect.gen(function* () {
          const entry = kept.get(key);
          if (entry === undefined) {
            return undefined;
          }
          if ("none" in entry) {
            if ((yield* Clock.currentTimeMillis) >= entry.until) {
              forget(key);
              return undefined;
            }
            kept.delete(key);
            kept.set(key, entry);
            return "none" as const;
          }
          kept.delete(key);
          kept.set(key, entry);
          return entry;
        });

      /** Whether `place`'s account is signed in and its workspace on screen. */
      const stillWanted = (place: SlackPicturePlace) =>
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

      // Only the workspace on screen keeps pictures: another selected, or
      // this one left, and what it kept goes. Run inside every change, so
      // nothing here waits.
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

      const fetchPicture = (place: SlackPicturePlace, token: string) =>
        server.readSlackPicture(token, place.workspaceId, place.slackPersonId).pipe(
          Effect.flatMap((body) =>
            readBody(body).pipe(
              Effect.map((bytes): Kept | "broken" =>
                bytes === undefined ? "none" : keptPictureOf(body.kind, bytes),
              ),
              Effect.catch(() => Effect.succeed("broken" as const)),
            ),
          ),
          Effect.map((read) => (read === "broken" ? undefined : read)),
          Effect.catchTags({
            SlackPersonNotFound: () => Effect.succeed<Kept>("none"),
            WorkspaceNotFound: () => Effect.succeed<Kept>("none"),
            WorkspaceActionNotAllowed: () => Effect.succeed<Kept>("none"),
            InvalidWorkspaceRequest: () => Effect.succeed<Kept>("none"),
            NotSignedIn: () => Effect.succeed(undefined),
            ServerUnreachable: () => Effect.succeed(undefined),
          }),
        );

      const serve = (place: SlackPicturePlace): Effect.Effect<SlackPictureAnswer> =>
        Effect.gen(function* () {
          const session = (yield* accounts.signedInSessions).find(
            (candidate) => candidate.accountId === place.accountId,
          );
          const shown = yield* messages.heldSlackAuthor(
            place.accountId,
            place.workspaceId,
            place.slackPersonId,
          );
          if (!shown) {
            return notFound;
          }
          if (session === undefined) {
            return unavailable;
          }
          const key = keyOf(place);
          const entry = yield* keptFor(key);
          if (entry !== undefined) {
            return answerOf(entry);
          }
          const waiting = reading.get(key);
          if (waiting !== undefined) {
            return yield* Deferred.await(waiting);
          }
          const done = yield* Deferred.make<SlackPictureAnswer>();
          reading.set(key, done);
          return yield* Effect.gen(function* () {
            const read = yield* fetchPicture(place, session.token);
            const answer = read === undefined ? unavailable : answerOf(read);
            // Kept only while it is still wanted: the account signed in
            // and the workspace on screen, as when it was asked.
            if (read !== undefined && (yield* stillWanted(place))) {
              yield* keep(key, read);
            }
            yield* Deferred.succeed(done, answer);
            return answer;
          }).pipe(
            // Whatever stopped the read, the rows waiting on it get an answer.
            Effect.ensuring(
              Deferred.succeed(done, unavailable).pipe(
                Effect.andThen(Effect.sync(() => reading.delete(key))),
              ),
            ),
          );
        });

      return SlackPictures.of({ serve });
    }),
  );
}
