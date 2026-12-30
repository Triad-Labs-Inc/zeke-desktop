import { detectFileKind, fileContentTypes, type FileKind } from "@zeke/shared/messageFileRules";
import { Duration, Effect, Option, Schema } from "effect";
import { readAtMost } from "./files/fileBodies.ts";

/**
 * Fetching from another site: the one loop every fetch of another site's
 * address goes through ({@link followRedirects}), and on it the one fetch
 * of a picture ({@link fetchPicture}): a Slack person's
 * (`slack/slackApi.ts`), a Zeke member's for the bot's posts
 * (`slack/slackIcons.ts`), and a link preview's (`LinkPreviews.ts`, whose
 * pages go through the loop too, `linkPreviews/publicFetch.ts`). The same
 * rules for every caller:
 *
 * - each address, the first and every redirect's, must pass the caller's
 *   check (an allow-list of hosts, or the link previews' address rule and
 *   its resolving), which may take effects: a redirect is followed by
 *   hand, at most `redirects` times, each to an allowed address;
 * - no credentials;
 * - a `content-length` past the bound (when the caller has one) is
 *   refused before the body, and a picture's body past it is cut off and
 *   refused, never read whole;
 * - a picture's kind comes from its first bytes alone, one of the
 *   caller's kinds;
 * - a picture's whole fetch, redirects included, has one time limit, and
 *   the body's read is cancelled when it runs out.
 *
 * One failure for all: the caller answers its own "no picture".
 */

/** A picture refused: not allowed, moved elsewhere, too large, not an image of the kinds, or no answer. */
export class PictureRefused extends Schema.TaggedError<
  PictureRefused,
  { readonly brand: unique symbol }
>()("PictureRefused", {}) {}

/**
 * An answer refused by {@link followRedirects}, and why: `not-allowed`, an
 * address (the first or a redirect's) the caller's check refused, or too
 * many redirects; `too-large`, a `200` whose `content-length` says more
 * than `maxBytes`; `rate-limited`, a `429`, with its `Retry-After` in
 * seconds; `failed`, no answer, a redirect with no usable `location`, or
 * any other `status`. Most callers answer every reason alike.
 */
export class OtherSiteRefused extends Schema.TaggedError<
  OtherSiteRefused,
  { readonly brand: unique symbol }
>()("OtherSiteRefused", {
  reason: Schema.Literals(["not-allowed", "too-large", "rate-limited", "failed"]),
  retryAfterSeconds: Schema.optionalKey(Schema.Number),
  status: Schema.optionalKey(Schema.Number),
}) {}

/** A refusal of `reason` with no wait. */
const refused = (reason: "not-allowed" | "too-large" | "failed") =>
  new OtherSiteRefused({ reason });

/**
 * A `Retry-After` in whole seconds, kept between 1 and an hour; a minute
 * when missing or not a number. The one reading of it, for another site's
 * answer and Slack's alike.
 */
export const retryAfterSecondsOf = (header: string | null) => {
  const seconds = header === null ? Number.NaN : Number(header.trim());
  return Number.isInteger(seconds) ? Math.min(Math.max(seconds, 1), 3600) : 60;
};

/** A picture's bytes, and its kind read from them. */
export interface Picture {
  readonly bytes: Uint8Array;
  readonly kind: FileKind;
}

/** How {@link followRedirects} goes. */
export interface FollowRules {
  /** Whether an address (the first, or a redirect's) may be fetched. */
  readonly isAllowed: (address: string) => Effect.Effect<boolean>;
  readonly redirects: number;
  readonly accept: string;
  /** More headers, such as a `user-agent`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** A `200` whose `content-length` says more is refused before its body. */
  readonly maxBytes?: number;
}

/** What a caller allows of a picture. */
export interface PictureRules {
  /** Whether an address (the first, or a redirect's) may be fetched. */
  readonly isAllowed: (address: string) => Effect.Effect<boolean>;
  /** The kinds accepted, read from the bytes. */
  readonly kinds: ReadonlyArray<FileKind>;
  readonly maxBytes: number;
  readonly redirects: number;
  readonly timeout: Duration.Duration;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A synchronous allow-list as a {@link FollowRules.isAllowed}. */
export const allowedBy =
  (isAllowed: (address: string) => boolean) =>
  (address: string): Effect.Effect<boolean> =>
    Effect.succeed(isAllowed(address));

/** Cancels a body nobody will read; a failure to cancel changes nothing. */
export const cancelBody = (response: Response) =>
  Effect.tryPromise({
    try: () => response.body?.cancel() ?? Promise.resolve(),
    catch: () => refused("failed"),
  }).pipe(Effect.ignore);

/** A redirect's `location`, resolved against the address that answered it; `undefined` when it is no URL. */
const resolvedLocation = (location: string, base: string) => {
  try {
    return new URL(location, base).href;
  } catch {
    return undefined;
  }
};

/** The `200` answer at an address, after its redirects, with the address it came from. */
export interface OtherSiteAnswer {
  readonly response: Response;
  readonly url: string;
}

/**
 * Fetches `address` under `rules` (see the top of this file), following
 * redirects by hand: the `200` answer, its body not yet read. Interrupted,
 * the fetch in flight is aborted.
 */
export const followRedirects = (
  fetch: typeof globalThis.fetch,
  address: string,
  rules: FollowRules,
): Effect.Effect<OtherSiteAnswer, OtherSiteRefused> =>
  Effect.gen(function* () {
    let url = address;
    for (let hop = 0; hop <= rules.redirects; hop += 1) {
      if (!(yield* rules.isAllowed(url))) {
        return yield* refused("not-allowed");
      }
      const current = url;
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetch(current, {
            method: "GET",
            headers: { accept: rules.accept, ...rules.headers },
            credentials: "omit",
            redirect: "manual",
            signal,
          }),
        catch: () => refused("failed"),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        yield* cancelBody(response);
        const next = location === null ? undefined : resolvedLocation(location, current);
        if (next === undefined) {
          return yield* refused("failed");
        }
        url = next;
        continue;
      }
      if (response.status === 429) {
        yield* cancelBody(response);
        return yield* new OtherSiteRefused({
          reason: "rate-limited",
          retryAfterSeconds: retryAfterSecondsOf(response.headers.get("retry-after")),
        });
      }
      if (response.status !== 200) {
        yield* cancelBody(response);
        return yield* new OtherSiteRefused({ reason: "failed", status: response.status });
      }
      const length = Number(response.headers.get("content-length") ?? "0");
      if (rules.maxBytes !== undefined && length > rules.maxBytes) {
        yield* cancelBody(response);
        return yield* refused("too-large");
      }
      return { response, url: current };
    }
    return yield* refused("not-allowed");
  });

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
      if (Option.isNone(read)) {
        return undefined;
      }
      const kind = detectFileKind(read.value);
      return kind === null || !rules.kinds.includes(kind) ? undefined : { bytes: read.value, kind };
    }),
  );

/** Fetches the picture at `address` under `rules` (see the header). */
export const fetchPicture = (
  fetch: typeof globalThis.fetch,
  address: string,
  rules: PictureRules,
): Effect.Effect<Picture, PictureRefused> =>
  followRedirects(fetch, address, {
    isAllowed: rules.isAllowed,
    redirects: rules.redirects,
    accept: rules.kinds.map((kind) => fileContentTypes[kind]).join(", "),
    maxBytes: rules.maxBytes,
    ...(rules.headers === undefined ? {} : { headers: rules.headers }),
  }).pipe(
    Effect.flatMap(({ response }) =>
      response.body === null ? Effect.undefined : readPicture(response.body, rules),
    ),
    Effect.timeoutOrElse({ duration: rules.timeout, orElse: () => Effect.undefined }),
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((picture) =>
      picture === undefined ? Effect.fail(new PictureRefused()) : Effect.succeed(picture),
    ),
  );
