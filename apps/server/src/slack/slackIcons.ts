import { findSlackIconPicture } from "@zeke/db";
import type { WorkspacesUnavailable } from "@zeke/shared";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import {
  isMemberPictureAddress,
  slackIconKinds,
  slackIconMaxBytes,
  slackIconPath,
  slackIconTokenShape,
} from "@zeke/shared/slackIcons";
import { Duration, Effect, Option } from "effect";
import { fetchPicture, type Picture, type PictureRules, readPicture } from "../pictureFetch.ts";
import { databaseFailures, type runOn } from "../Workspaces.ts";

/**
 * The pictures of the Zeke Sync bot's posts (`@zeke/shared/slackIcons`
 * says why the address is a token): what `GET /api/slack/icons/<token>`
 * answers.
 *
 * A member's picture has one source, `users.image` from Google's sign-in,
 * fetched from Google's picture hosts alone ({@link memberPictureRules});
 * Zeke stores no picture of its own. The token is read back first
 * (`findSlackIconPicture`), every time: a retired token, or one of a
 * member removed, stops at once. Only then the cache (Cloudflare's
 * `caches.default` in the Worker), keyed by the server's own address and
 * the token alone, spares Google the fetch; a token's picture never
 * changes, since a new picture gets a new token. A fetch Google refused
 * is kept too, as a marker for {@link refusedSeconds}, so a token that
 * cannot be served costs Google one request in that time, not one a hit;
 * a marker is read only after the token's check, like a picture. Writes
 * to the cache run after the answer (`inBackground`, a Worker's
 * `waitUntil`).
 *
 * Never log the token, the address or the bytes.
 */

/**
 * The cache in front of Google: `match` and `put` of the Web Cache API,
 * as Cloudflare's `caches.default` has them. Its failures are ignored.
 */
export interface SlackIconCache {
  readonly match: (key: string) => Promise<Response | undefined>;
  readonly put: (key: string, response: Response) => Promise<void>;
}

/** No cache: every icon is fetched from Google. */
export const noSlackIconCache: SlackIconCache = {
  match: () => Promise.resolve(undefined),
  put: () => Promise.resolve(),
};

/**
 * How a member's picture is fetched: from Google's picture hosts alone,
 * at most two redirects (each to one of them), five seconds,
 * `slackIconMaxBytes`, PNG, JPEG or GIF by its bytes.
 */
const memberPictureRules: PictureRules = {
  isAllowed: isMemberPictureAddress,
  kinds: slackIconKinds,
  maxBytes: slackIconMaxBytes,
  redirects: 2,
  timeout: Duration.seconds(5),
};

/** How long Slack, and our cache, may keep an icon: a day, never revalidated. */
export const slackIconCacheControl = "public, max-age=86400, immutable";

/** How long a refused fetch is kept before Google is asked again: five minutes. */
const refusedSeconds = 300;

/** The header that marks a cache entry as a refused fetch: it has no body. */
const refusedHeader = "x-icon-refused";

/** What the cache holds for a token: its picture, or a refused fetch. */
type Cached =
  { readonly kind: "picture"; readonly picture: Picture } | { readonly kind: "refused" };

/** The cache entry of a picture: its bytes, its kind, kept a day. */
const pictureEntry = (picture: Picture) => () =>
  new Response(picture.bytes.slice(), {
    status: 200,
    headers: {
      "content-type": fileContentTypes[picture.kind],
      "cache-control": slackIconCacheControl,
    },
  });

/** The cache entry of a refused fetch: no body, kept {@link refusedSeconds}. */
const refusedEntry = () =>
  new Response(null, {
    status: 200,
    headers: {
      [refusedHeader]: "1",
      "cache-control": `public, max-age=${refusedSeconds}`,
    },
  });

/** The icons, over the database (`run`), `fetch` and the cache. */
export const makeSlackIcons = (options: {
  readonly run: ReturnType<typeof runOn>;
  readonly fetch: typeof globalThis.fetch;
  readonly cache: SlackIconCache;
  readonly publicOrigin: string;
  /** Runs work after the answer (`Rooms.inBackground`). */
  readonly inBackground: (work: Effect.Effect<void>) => Effect.Effect<void>;
}) => {
  const { run, cache } = options;

  /** What the cache holds for `key`, a picture read again with the same rules, or `undefined`. */
  const fromCache = (key: string): Effect.Effect<Cached | undefined> =>
    Effect.promise(async () => {
      try {
        return await cache.match(key);
      } catch {
        return undefined;
      }
    }).pipe(
      Effect.flatMap((cached): Effect.Effect<Cached | undefined> => {
        if (cached === undefined || cached.status !== 200) {
          return Effect.undefined;
        }
        if (cached.headers.get(refusedHeader) !== null) {
          return Effect.promise(() => cached.body?.cancel() ?? Promise.resolve()).pipe(
            Effect.as({ kind: "refused" } as const),
          );
        }
        return cached.body === null
          ? Effect.undefined
          : readPicture(cached.body, memberPictureRules).pipe(
              Effect.map((picture) =>
                picture === undefined ? undefined : ({ kind: "picture", picture } as const),
              ),
            );
      }),
    );

  /** Keeps `response` at `key`, after the answer; a failure is ignored. */
  const toCache = (key: string, response: () => Response) =>
    options.inBackground(
      Effect.promise(async () => {
        try {
          await cache.put(key, response());
        } catch {
          // The cache is a help, never a need.
        }
      }),
    );

  /**
   * The picture of the icon `token`, or `None` for a token of another
   * shape, unknown or retired, of a member removed, without a picture,
   * or one Google did not give within the rules: one answer for all.
   * Fails only when the database cannot answer.
   */
  const icon = (token: string): Effect.Effect<Option.Option<Picture>, WorkspacesUnavailable> =>
    Effect.gen(function* () {
      if (!slackIconTokenShape.test(token)) {
        return Option.none();
      }
      const address = yield* run(findSlackIconPicture(token)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (address === null) {
        return Option.none();
      }
      const key = `${options.publicOrigin}${slackIconPath(token)}`;
      const cached = yield* fromCache(key);
      if (cached !== undefined) {
        return cached.kind === "picture" ? Option.some(cached.picture) : Option.none();
      }
      const fetched = yield* fetchPicture(options.fetch, address, memberPictureRules).pipe(
        Effect.option,
      );
      yield* toCache(key, Option.isSome(fetched) ? pictureEntry(fetched.value) : refusedEntry);
      return fetched;
    });

  return { icon };
};
