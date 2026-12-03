import { findSlackIconPicture } from "@zeke/db";
import type { WorkspacesUnavailable } from "@zeke/shared";
import {
  isMemberPictureAddress,
  slackIconKinds,
  slackIconMaxBytes,
  slackIconPath,
  slackIconTokenShape,
} from "@zeke/shared/slackIcons";
import { Duration, Effect, Option } from "effect";
import { allowedBy, fetchPicture, type Picture, type PictureRules } from "../pictureFetch.ts";
import { type PictureCache, putCachedPicture, readCachedPicture } from "../pictureCache.ts";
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
 * How a member's picture is fetched: from Google's picture hosts alone,
 * at most two redirects (each to one of them), five seconds,
 * `slackIconMaxBytes`, PNG, JPEG or GIF by its bytes.
 */
const memberPictureRules: PictureRules = {
  isAllowed: allowedBy(isMemberPictureAddress),
  kinds: slackIconKinds,
  maxBytes: slackIconMaxBytes,
  redirects: 2,
  timeout: Duration.seconds(5),
};

/** How long Slack, and our cache, may keep an icon: a day, never revalidated. */
export const slackIconCacheControl = "public, max-age=86400, immutable";

/** How long a refused fetch is kept before Google is asked again: five minutes. */
const refusedSeconds = 300;

/** How long our cache keeps an icon, and a refused fetch. */
const iconLifetimes = { pictureCacheControl: slackIconCacheControl, refusedSeconds };

/** The icons, over the database (`run`), `fetch` and the cache. */
export const makeSlackIcons = (options: {
  readonly run: ReturnType<typeof runOn>;
  readonly fetch: typeof globalThis.fetch;
  readonly cache: PictureCache;
  readonly publicOrigin: string;
  /** Runs work after the answer (`Rooms.inBackground`). */
  readonly inBackground: (work: Effect.Effect<void>) => Effect.Effect<void>;
}) => {
  const { run, cache } = options;

  /** Keeps `picture` (or a refused marker) at `key`, after the answer. */
  const toCache = (key: string, picture: Picture | undefined) =>
    options.inBackground(putCachedPicture(cache, key, picture, iconLifetimes));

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
      const cached = yield* readCachedPicture(cache, key, memberPictureRules);
      if (cached !== undefined) {
        return cached.kind === "picture" ? Option.some(cached.picture) : Option.none();
      }
      const fetched = yield* fetchPicture(options.fetch, address, memberPictureRules).pipe(
        Effect.option,
      );
      yield* toCache(key, Option.getOrUndefined(fetched));
      return fetched;
    });

  return { icon };
};
