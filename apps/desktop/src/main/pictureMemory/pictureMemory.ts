import { imageSizeOf } from "@zeke/shared/imageSizes";
import { detectFileKind, type FileKind } from "@zeke/shared/messageFileRules";
import { Clock, Deferred, Effect, Semaphore } from "effect";
import type { WorkspacesView } from "@zeke/shared";
import { Accounts } from "../accounts/Accounts.ts";
import type { FileBody } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * Small pictures the main process fetches from the server with the
 * account's `signed-in` token and keeps in memory, for the window's
 * `<img>` through the app's scheme (`fileProtocol.ts`): the Slack pictures
 * of people only in Slack (`SlackPictures.ts`) and the pictures of link
 * previews (`LinkPreviewPictures.ts`). Each says which picture a place
 * names, whether the window shows it, and how to fetch it; this holds
 * what they share:
 *
 * - Nothing the server sends reaches the window before it is bounded:
 *   {@link readPictureBody} reads at most a picture's most bytes, and
 *   {@link shownPictureOf} keeps one only of the four image kinds by its
 *   bytes, agreeing with the `content-type`, with a header whose size the
 *   caller allows, checked before the window decodes anything.
 * - Kept in memory only, never on the disk: at most `maxBytes` and
 *   `maxEntries`, the least recently used out. A picture the server has
 *   not (or one refused) is remembered as none for `noneLifetimeMillis`
 *   when given, else not at all; a failure of the connection never is.
 *   By default only the workspace on screen keeps any (`keepKey` says
 *   otherwise): what is kept goes when another is selected or it is left,
 *   and with the account when it signs out (or is no longer confirmed). One request per picture at a time,
 *   however many `<img>` ask, and at most `readsAtOnce` requests of the
 *   memory at a time (a page of many pictures, such as Settings › Emoji's
 *   list, queues the rest rather than opening hundreds at once).
 *
 * Never log an id, an address or bytes.
 */

/** What the scheme answers for one picture. */
export type PictureAnswer =
  | { readonly status: "ok"; readonly kind: FileKind; readonly bytes: Uint8Array }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" };

/** A picture that may reach the window. */
export interface ShownPicture {
  readonly kind: FileKind;
  readonly bytes: Uint8Array;
}

/**
 * What a fetch found: the picture, `"none"` for no picture to give (the
 * server has none, refused it, or it is not one the window may decode),
 * or `undefined` for no answer (the connection, the sign-in).
 */
export type FetchedPicture = ShownPicture | "none" | undefined;

/** Where a picture belongs: one account's workspace. */
export interface PicturePlace {
  readonly accountId: string;
  readonly workspaceId: string;
}

const notFound: PictureAnswer = { status: "not-found" };
const unavailable: PictureAnswer = { status: "unavailable" };

/** Reads the whole body, at most `maxBytes`, or `undefined` past it or short of its length. */
export const readPictureBody = (body: FileBody, maxBytes: number) =>
  Effect.tryPromise({
    // Stopped (a read past its time), the request is cancelled too.
    try: async (signal) => {
      if (body.size !== undefined && (body.size === 0 || body.size > maxBytes)) {
        body.cancel();
        return undefined;
      }
      const reader = body.body.getReader();
      signal.addEventListener(
        "abort",
        () => {
          reader.cancel().catch(() => {});
          body.cancel();
        },
        { once: true },
      );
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
 * kinds by its bytes, agreeing with the `content-type` (`kind`), with a
 * header whose size `isShown` allows.
 */
export const shownPictureOf = (
  kind: FileKind | null,
  bytes: Uint8Array,
  isShown: (width: number, height: number) => boolean,
): ShownPicture | undefined => {
  const detected = detectFileKind(bytes);
  const size = imageSizeOf(bytes);
  return detected !== null && detected === kind && size !== null && isShown(size.width, size.height)
    ? { kind: detected, bytes }
    : undefined;
};

/**
 * A server answer's body read and checked (`readPictureBody`,
 * `shownPictureOf`): the picture, `"none"` for one past its bounds or of
 * no kind allowed, `undefined` for a body that broke off.
 */
export const pictureOfBody = (
  body: FileBody,
  maxBytes: number,
  isShown: (width: number, height: number) => boolean,
): Effect.Effect<FetchedPicture> =>
  readPictureBody(body, maxBytes).pipe(
    Effect.map(
      (bytes): FetchedPicture =>
        (bytes === undefined ? undefined : shownPictureOf(body.kind, bytes, isShown)) ?? "none",
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );

/** How many requests one picture memory has out at once, by default: as many as a browser opens to one host. */
export const defaultReadsAtOnce = 6;

/**
 * How long one picture's read may take, headers and body: 20 seconds. A
 * body that stalls would otherwise hold one of the {@link defaultReadsAtOnce}
 * permits until the connection's own timeout, minutes later.
 */
export const defaultReadTimeoutMillis = 20_000;

/** What memory holds for a picture: a none with when it stops counting. */
type Entry = ShownPicture | { readonly none: true; readonly until: number };

const sizeOf = (entry: Entry) => ("bytes" in entry ? entry.bytes.length : 0);

/** The account and workspace part of a key, ending with its slash. */
const workspacePrefixOf = (accountId: string, workspaceId: string) =>
  `${accountId}/${workspaceId}/`;

/** The key memory keeps the picture `name` of `place`'s workspace under. */
export const pictureKeyOf = (place: PicturePlace, name: string) =>
  `${workspacePrefixOf(place.accountId, place.workspaceId)}${name}`;

/** The default of `keepKey`: only the workspace on screen keeps pictures. */
export const keepsWorkspaceOnScreen = (view: WorkspacesView, key: string) =>
  view.selected !== null &&
  key.startsWith(workspacePrefixOf(view.selected.accountId, view.selected.workspaceId));

/**
 * One memory of pictures (see the top of this file). `serve(place, key,
 * fetch)` answers the picture `key` names in `place`'s workspace (the
 * caller's own name for it, which must change when the picture can),
 * `undefined` when the window does not show it, which answers not found
 * and asks nothing.
 */
export const makePictureMemory = (options: {
  readonly maxBytes: number;
  readonly maxEntries: number;
  /** How long a none is remembered; `undefined` remembers none. */
  readonly noneLifetimeMillis: number | undefined;
  /** The most requests out at once; {@link defaultReadsAtOnce} when not given. */
  readonly readsAtOnce?: number;
  /** How long one read may take; {@link defaultReadTimeoutMillis} when not given. */
  readonly readTimeoutMillis?: number;
  /**
   * Whether the picture `key` names ({@link pictureKeyOf}) is kept while
   * the workspaces are `view`, asked after every change of it and when a
   * read ends; {@link keepsWorkspaceOnScreen} when not given. Pictures the
   * rail shows for every workspace keep only those it lists now
   * (`WorkspaceIconPictures.ts`).
   */
  readonly keepKey?: (view: WorkspacesView, key: string) => boolean;
}) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    // Insertion order is use order: a read moves its entry to the end.
    // Changed only in synchronous steps, so no fiber sees it half done.
    const kept = new Map<string, Entry>();
    let keptBytes = 0;
    const reading = new Map<string, Deferred.Deferred<PictureAnswer>>();
    const readPermits = yield* Semaphore.make(options.readsAtOnce ?? defaultReadsAtOnce);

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

    const keep = (key: string, picture: ShownPicture | "none") =>
      Effect.gen(function* () {
        if (picture === "none" && options.noneLifetimeMillis === undefined) {
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        forget(key);
        const stored: Entry =
          picture === "none"
            ? { none: true, until: now + (options.noneLifetimeMillis ?? 0) }
            : picture;
        kept.set(key, stored);
        keptBytes += sizeOf(stored);
        for (const oldKey of kept.keys()) {
          if (keptBytes <= options.maxBytes && kept.size <= options.maxEntries) {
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
        if ("none" in entry && (yield* Clock.currentTimeMillis) >= entry.until) {
          forget(key);
          return undefined;
        }
        kept.delete(key);
        kept.set(key, entry);
        return "none" in entry ? notFound : ({ status: "ok", ...entry } as const);
      });

    const keepKey = options.keepKey ?? keepsWorkspaceOnScreen;

    /** Whether `place`'s account is signed in and `key` still kept (`keepKey`). */
    const stillWanted = (place: PicturePlace, key: string) =>
      Effect.gen(function* () {
        const view = yield* workspaces.view;
        const sessions = yield* accounts.signedInSessions;
        return (
          keepKey(view, key) && sessions.some((session) => session.accountId === place.accountId)
        );
      });

    // What `keepKey` no longer keeps goes with every change: by default,
    // another workspace selected or this one left. Run inside every
    // change, so nothing here waits.
    yield* workspaces.follow(
      Effect.gen(function* () {
        const view = yield* workspaces.view;
        forgetUnless((key) => keepKey(view, key));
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

    const serve = (
      place: PicturePlace,
      name: string | undefined,
      fetch: (token: string) => Effect.Effect<FetchedPicture>,
    ): Effect.Effect<PictureAnswer> =>
      Effect.gen(function* () {
        const session = (yield* accounts.signedInSessions).find(
          (candidate) => candidate.accountId === place.accountId,
        );
        if (name === undefined) {
          return notFound;
        }
        if (session === undefined) {
          return unavailable;
        }
        const key = pictureKeyOf(place, name);
        const entry = yield* keptFor(key);
        if (entry !== undefined) {
          return entry;
        }
        const waiting = reading.get(key);
        if (waiting !== undefined) {
          return yield* Deferred.await(waiting);
        }
        const done = yield* Deferred.make<PictureAnswer>();
        reading.set(key, done);
        return yield* Effect.gen(function* () {
          // Waiting here keeps the read merged: later asks of the same
          // picture await `done` without taking a permit of their own. A
          // read past its time (a body that stalls) gives its permit back
          // and answers unavailable, remembered for nothing.
          const read = yield* fetch(session.token).pipe(
            Effect.timeoutOrElse({
              duration: options.readTimeoutMillis ?? defaultReadTimeoutMillis,
              orElse: () => Effect.succeed<FetchedPicture>(undefined),
            }),
            Semaphore.withPermit(readPermits),
          );
          const answer: PictureAnswer =
            read === undefined
              ? unavailable
              : read === "none"
                ? notFound
                : { status: "ok", kind: read.kind, bytes: read.bytes };
          // Kept only while it is still wanted: the account signed in
          // and the picture kept (`keepKey`), as when it was asked.
          if (read !== undefined && (yield* stillWanted(place, key))) {
            yield* keep(key, read);
          }
          yield* Deferred.succeed(done, answer);
          return answer;
        }).pipe(
          // Whatever stopped the read, the `<img>` waiting on it get an answer.
          Effect.ensuring(
            Deferred.succeed(done, unavailable).pipe(
              Effect.andThen(Effect.sync(() => reading.delete(key))),
            ),
          ),
        );
      });

    /**
     * The picture `name` names in `place`'s workspace when memory holds it
     * now, else `undefined`: never asks the server (a rescue copy's
     * pictures, `deckRescuePictures.ts`, must not read with an access the
     * person lost).
     */
    const keptPicture = (
      place: PicturePlace,
      name: string,
    ): Effect.Effect<ShownPicture | undefined> =>
      Effect.map(keptFor(pictureKeyOf(place, name)), (entry) =>
        entry?.status === "ok" ? { kind: entry.kind, bytes: entry.bytes } : undefined,
      );

    return { serve, kept: keptPicture };
  });
