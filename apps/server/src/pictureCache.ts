import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { Effect } from "effect";
import { type Picture, type PictureRules, readPicture } from "./otherSiteFetch.ts";

/**
 * A cache of pictures fetched from other sites, in front of them: the bot
 * posts' icons (`slack/slackIcons.ts`) and link previews' pictures
 * (`LinkPreviews.ts`). Cloudflare's `caches.default` in the Worker
 * (`Server.ts`), none in tests and under `alchemy dev`. An entry is a
 * picture, read back with the same rules as a fetch, or a marker of a
 * refused fetch, so a picture that cannot be served costs its site one
 * request in the marker's time, not one per hit. The caller reads an entry
 * only after its own check of who may see the picture, and keys it by
 * what it may not show (a token, a digest), never by the site's address,
 * under {@link pictureCacheOrigin}.
 * Its failures are ignored: the cache is a help, never a need.
 */

/**
 * The origin of every key of this cache: `.invalid` never resolves
 * (RFC 6761), so no request, ours or anyone's, has such an address.
 * Cloudflare's cache is shared with the zone's fetches, so a key on a
 * real address could be reached by a request for it; a key here can be
 * reached only by the code that makes it, after its own checks.
 */
export const pictureCacheOrigin = "https://picture-cache.invalid";

/** `match` and `put` of the Web Cache API, as Cloudflare's `caches.default` has them. */
export interface PictureCache {
  readonly match: (key: string) => Promise<Response | undefined>;
  readonly put: (key: string, response: Response) => Promise<void>;
}

/** No cache: every picture is fetched. */
export const noPictureCache: PictureCache = {
  match: () => Promise.resolve(undefined),
  put: () => Promise.resolve(),
};

/** The header that marks an entry as a refused fetch: it has no body. */
const refusedHeader = "x-picture-refused";

/** What an entry holds: a picture, or a refused fetch. */
export type CachedPicture =
  { readonly kind: "picture"; readonly picture: Picture } | { readonly kind: "refused" };

/**
 * How long a refused fetch is kept before its site is asked again: five
 * minutes, for every caller.
 */
export const refusedPictureSeconds = 300;

/** How long entries stay: a picture's `cache-control`, and a refused fetch's seconds. */
export interface PictureCacheLifetimes {
  readonly pictureCacheControl: string;
  readonly refusedSeconds: number;
}

/** What `cache` holds at `key`, a picture read again under `rules`, or `undefined`. */
export const readCachedPicture = (
  cache: PictureCache,
  key: string,
  rules: Pick<PictureRules, "kinds" | "maxBytes">,
): Effect.Effect<CachedPicture | undefined> =>
  Effect.promise(async () => {
    try {
      return await cache.match(key);
    } catch {
      return undefined;
    }
  }).pipe(
    Effect.flatMap((cached): Effect.Effect<CachedPicture | undefined> => {
      if (cached === undefined || cached.status !== 200) {
        return Effect.undefined;
      }
      if (cached.headers.get(refusedHeader) !== null || cached.body === null) {
        return Effect.promise(() => cached.body?.cancel() ?? Promise.resolve()).pipe(
          Effect.as({ kind: "refused" } as const),
        );
      }
      return readPicture(cached.body, rules).pipe(
        Effect.map((picture) =>
          picture === undefined ? undefined : ({ kind: "picture", picture } as const),
        ),
      );
    }),
  );

/** Keeps `picture` at `key`, or a refused marker for `undefined`; a failure is ignored. */
export const putCachedPicture = (
  cache: PictureCache,
  key: string,
  picture: Picture | undefined,
  lifetimes: PictureCacheLifetimes,
): Effect.Effect<void> =>
  Effect.promise(async () => {
    try {
      await cache.put(
        key,
        picture === undefined
          ? new Response(null, {
              status: 200,
              headers: {
                [refusedHeader]: "1",
                "cache-control": `public, max-age=${String(lifetimes.refusedSeconds)}`,
              },
            })
          : new Response(picture.bytes.slice(), {
              status: 200,
              headers: {
                "content-type": fileContentTypes[picture.kind],
                "cache-control": lifetimes.pictureCacheControl,
              },
            }),
      );
    } catch {
      // The cache is a help, never a need.
    }
  });
