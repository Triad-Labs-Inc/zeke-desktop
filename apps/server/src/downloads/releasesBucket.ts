import * as Cloudflare from "@alchemy.run/cloudflare";
import { macBucketKeyOf, releaseFileNamePrefix } from "@zeke/shared/desktopDownloads";
import { RemovalPolicy, RuntimeContext } from "alchemy";
import { Effect, Option } from "effect";
import { Downloads, DownloadsUnavailable, type StoredFile } from "../Downloads.ts";

/**
 * The R2 bucket that holds the desktop app's published files, and the
 * `Downloads` service over it. `Server.ts` declares it only for the Worker
 * with the production database, so `alchemy dev` and every other stage have
 * no bucket and need no new credential; the release workflow uploads to it.
 *
 * - The explicit name and `RemovalPolicy.protect()` make Alchemy refuse any
 *   change that would replace or delete the bucket (a new name replaces
 *   it). `forceDestroy` stays off, so even a destroy that got past that
 *   would leave the bucket and its files.
 * - No public access: no `r2.dev` address and no custom domain. The Worker
 *   is the only way in, read-only, through its binding.
 * - The lock keeps every versioned file (`mac/Zeke-…`, the names that start
 *   with `releaseFileNamePrefix` in `@zeke/shared`) exactly as it was
 *   first uploaded: while the rule exists, R2 refuses to overwrite or
 *   delete it, whoever signs the request, the upload token included. Only
 *   someone allowed to change the bucket's settings can remove the rule,
 *   and dropping it from here would. An installed app checks an update
 *   archive against the hash the feed names, so a published name must
 *   never get other bytes, and a release that failed halfway needs a new
 *   version. The feed, `mac/latest-mac.yml`, is outside the lock because
 *   each release replaces it; each version's copy of it
 *   (`Zeke-<version>-mac.yml`) is inside, so the feed can be put back, and
 *   so is each withdrawal marker, so nobody can remove one
 *   (`macReleaseFiles.withdrawnMarker` in `@zeke/shared` says why that
 *   matters).
 */
const declareReleasesBucket = Cloudflare.R2.Bucket("ReleasesBucket", {
  name: "zeke-desktop-releases",
  publicAccess: false,
  locks: [
    {
      id: "published-files-are-permanent",
      enabled: true,
      prefix: macBucketKeyOf(releaseFileNamePrefix),
      condition: { type: "Indefinite" },
    },
  ],
}).pipe(RemovalPolicy.protect());

/**
 * Alchemy types the bucket's reads as needing its `RuntimeContext`, which
 * only a running Worker has; the binding reads the Worker's environment, not
 * the context. `RuntimeContext.phantom` provides nothing and satisfies the
 * type, as in `live/cloudflareRooms.ts`.
 */
const inWorker = Effect.provide(RuntimeContext.phantom);

const downloadsUnavailable = new DownloadsUnavailable();

/**
 * A failed read is a 503. The log gets a fixed sentence only: never the key
 * or R2's error, which names it.
 */
const answerFailure = <A>(
  read: Effect.Effect<A, Cloudflare.R2.R2Error, RuntimeContext>,
): Effect.Effect<A, DownloadsUnavailable> =>
  read.pipe(
    inWorker,
    Effect.catchTag("R2Error", () =>
      Effect.logWarning("Reading the releases bucket failed.").pipe(
        Effect.andThen(Effect.fail(downloadsUnavailable)),
      ),
    ),
  );

/** What R2 knows of an object, as a `StoredFile`. */
const storedFileOf = (object: Cloudflare.R2.R2Object): StoredFile => ({
  etag: object.httpEtag,
  size: object.size,
});

/** The `Downloads` service over the bucket, through the Worker's binding. */
const downloadsFromBucket = (bucket: Cloudflare.R2.ReadBucketClient) =>
  Downloads.of(
    Option.some({
      stat: (key) =>
        answerFailure(bucket.head(key)).pipe(
          Effect.map((object) => Option.map(Option.fromNullishOr(object), storedFileOf)),
        ),
      read: (key, { etag, span }) =>
        answerFailure(
          bucket.get(key, {
            // R2 reads the HTTP header, quoted tag included, as `httpEtag` gives it.
            onlyIf: new Headers({ "if-match": etag }),
            ...(span === undefined ? {} : { range: span }),
          }),
        ).pipe(
          Effect.flatMap((object) => {
            // No object: deleted. An object without a body: `If-Match` failed, so replaced.
            if (object === null || !("body" in object)) {
              return Effect.succeedNone;
            }
            // The platform's own stream goes straight into the response, so
            // the Worker streams the file without touching each chunk.
            if (object.readable === undefined) {
              return Effect.die("The R2 binding gave no native body stream.");
            }
            return Effect.succeedSome({ ...storedFileOf(object), body: object.readable });
          }),
        ),
      readText: (key, maxBytes) =>
        answerFailure(bucket.get(key)).pipe(
          Effect.flatMap((object) => {
            if (object === null) {
              return Effect.succeedNone;
            }
            // The size comes with the object, before its body is read.
            if (object.size > maxBytes) {
              return Effect.logWarning("A releases bucket file is larger than allowed.").pipe(
                Effect.andThen(Effect.fail(downloadsUnavailable)),
              );
            }
            return answerFailure(object.text()).pipe(Effect.asSome);
          }),
        ),
    }),
  );

/**
 * Declares the bucket, binds it to the Worker and returns the `Downloads`
 * service over it, in either phase of the Worker's setup: Alchemy registers
 * the binding while it plans the Stack, and the running Worker reads it
 * back (`Cloudflare.R2.ReadBucketBinding`).
 */
export const connectReleaseDownloads = Effect.gen(function* () {
  const bucket = yield* declareReleasesBucket;
  return downloadsFromBucket(yield* Cloudflare.R2.ReadBucket(bucket));
});
