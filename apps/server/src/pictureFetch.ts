import { detectFileKind, fileContentTypes, type FileKind } from "@zeke/shared/messageFileRules";
import { Duration, Effect, Option, Schema } from "effect";
import { readAtMost } from "./files/fileBodies.ts";

/**
 * Fetching a picture from another site's allow-listed hosts: a Slack
 * person's (`slack/slackApi.ts`) or a Zeke member's for the bot's posts
 * (`slack/slackIcons.ts`). The same rules for every caller:
 *
 * - each address, the first and every redirect's, must pass the caller's
 *   check (`https` on a host of its list): a redirect is followed by hand,
 *   at most {@link PictureRules.redirects} times, each to an allowed
 *   address;
 * - no credentials;
 * - a `content-length` past the bound is refused before the body, and a
 *   body past it is cut off and refused, never read whole;
 * - the kind comes from the first bytes alone, one of the caller's kinds;
 * - the whole fetch, redirects included, has one time limit.
 *
 * One failure for all: the caller answers its own "no picture".
 */

/** A picture refused: not allowed, moved elsewhere, too large, not an image of the kinds, or no answer. */
export class PictureRefused extends Schema.TaggedError<
  PictureRefused,
  { readonly brand: unique symbol }
>()("PictureRefused", {}) {}

/** A picture's bytes, and its kind read from them. */
export interface Picture {
  readonly bytes: Uint8Array;
  readonly kind: FileKind;
}

/** What a caller allows. */
export interface PictureRules {
  /** Whether an address (the first, or a redirect's) may be fetched. */
  readonly isAllowed: (address: string) => boolean;
  /** The kinds accepted, read from the bytes. */
  readonly kinds: ReadonlyArray<FileKind>;
  readonly maxBytes: number;
  readonly redirects: number;
  readonly timeout: Duration.Duration;
}

/**
 * Reads a picture's body under `rules`: at most `maxBytes` (the stream is
 * cancelled past them), one of `kinds` by its first bytes; `undefined`
 * otherwise. Also for bytes read back from a cache, with the same rules.
 */
export const readPicture = (
  body: ReadableStream<Uint8Array>,
  rules: Pick<PictureRules, "kinds" | "maxBytes">,
): Effect.Effect<Picture | undefined> =>
  readAtMost(body, rules.maxBytes).pipe(
    Effect.map((read) => {
      const bytes = Option.getOrUndefined(read);
      const kind = bytes === undefined ? null : detectFileKind(bytes);
      return bytes === undefined || kind === null || !rules.kinds.includes(kind)
        ? undefined
        : { bytes, kind };
    }),
  );

/** Fetches the picture at `address` under `rules` (see the header). */
export const fetchPicture = (
  fetch: typeof globalThis.fetch,
  address: string,
  rules: PictureRules,
): Effect.Effect<Picture, PictureRefused> =>
  Effect.tryPromise({
    try: async (signal) => {
      let url = address;
      for (let hop = 0; hop <= rules.redirects; hop += 1) {
        if (!rules.isAllowed(url)) {
          return undefined;
        }
        const response = await fetch(url, {
          method: "GET",
          headers: { accept: rules.kinds.map((kind) => fileContentTypes[kind]).join(", ") },
          credentials: "omit",
          redirect: "manual",
          signal,
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (location === null) {
            return undefined;
          }
          url = new URL(location, url).href;
          continue;
        }
        if (response.status !== 200) {
          await response.body?.cancel();
          return undefined;
        }
        const length = Number(response.headers.get("content-length") ?? "0");
        if (length > rules.maxBytes) {
          await response.body?.cancel();
          return undefined;
        }
        return response.body ?? undefined;
      }
      return undefined;
    },
    catch: () => new PictureRefused(),
  }).pipe(
    // The body is read under the same time limit. A timeout interrupts
    // the read without cancelling the body's stream: the Worker drops it
    // when the response ends.
    Effect.flatMap((body) =>
      body === undefined ? Effect.succeed(undefined) : readPicture(body, rules),
    ),
    Effect.timeoutOrElse({
      duration: rules.timeout,
      orElse: () => Effect.fail(new PictureRefused()),
    }),
    Effect.flatMap((picture) =>
      picture === undefined ? Effect.fail(new PictureRefused()) : Effect.succeed(picture),
    ),
  );
