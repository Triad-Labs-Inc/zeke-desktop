import * as Cloudflare from "@alchemy.run/cloudflare";
import { unsentUploadLifetimeHours } from "@zeke/shared/messageFileRules";
import { RemovalPolicy, RuntimeContext } from "alchemy";
import { Effect, Option, Predicate } from "effect";
import { FileStore, FileStoreUnavailable } from "../FileStore.ts";
import type { ConnectedDatabaseKind } from "../serverDatabase.ts";

/**
 * The private R2 bucket that holds message files, and the `FileStore`
 * service over it. `Server.ts` declares it exactly for a Worker with a
 * database, the same decision as the database's (`serverDatabase.ts`):
 *
 * - under `alchemy dev`, Alchemy's local stand-in: the bucket gets a
 *   `dev:` name and the local Worker runtime simulates it on this
 *   machine's disk (under `.alchemy`), with no Cloudflare call and no
 *   credential;
 * - on the `prod` stage, a real bucket named `zeke-desktop-message-files`,
 *   protected like the releases bucket (`RemovalPolicy.protect()`: a
 *   change that would replace or delete it is refused);
 * - nowhere else: a stage without a database has no files.
 *
 * No public access: no `r2.dev` address, no custom domain, no CORS, no S3
 * credential. The Worker is the only way in, through its binding, after
 * the checks in `fileRoutes.ts`.
 *
 * The lifecycle rule aborts multipart uploads left unfinished for a day
 * (as long as `unsentFileLifetimeHours`, after which the sweep removes an
 * unsent upload's row):
 * the one thing no row can name is an upload the store started and the
 * Worker never recorded (it stopped between the two); see the top of
 * `@zeke/db`'s `messageFiles.ts`. The local stand-in has no lifecycle.
 */
const declareMessageFilesBucket = (kind: ConnectedDatabaseKind) => {
  const bucket = Cloudflare.R2.Bucket("MessageFilesBucket", {
    name: "zeke-desktop-message-files",
    publicAccess: false,
    lifecycleRules: [
      {
        id: "abort-unfinished-uploads",
        enabled: true,
        abortMultipartUploadsTransition: {
          condition: { type: "Age", maxAge: unsentUploadLifetimeHours * 60 * 60 },
        },
      },
    ],
  });
  return kind === "production" ? bucket.pipe(RemovalPolicy.protect()) : bucket;
};

/**
 * A Workers global: a pass-through stream that tells R2 how long the body
 * is, and errors when the bytes through it are more or fewer.
 */
declare const FixedLengthStream: new (
  expectedLength: number,
) => TransformStream<Uint8Array, Uint8Array>;

/**
 * Alchemy types the bucket's calls as needing its `RuntimeContext`, which
 * only a running Worker has; the binding reads the Worker's environment.
 * `RuntimeContext.phantom` satisfies the type, as in `releasesBucket.ts`.
 */
const inWorker = Effect.provide(RuntimeContext.phantom);

/**
 * A failed call is {@link FileStoreUnavailable}. The log gets a fixed
 * sentence only: never the key or R2's error, which names it.
 */
const answerFailure = <A>(
  call: Effect.Effect<A, Cloudflare.R2.R2Error, RuntimeContext>,
): Effect.Effect<A, FileStoreUnavailable> =>
  call.pipe(
    inWorker,
    Effect.catchTag("R2Error", () =>
      Effect.logWarning("A call to the message files bucket failed.").pipe(
        Effect.andThen(Effect.fail(new FileStoreUnavailable())),
      ),
    ),
  );

/**
 * R2's error code for a multipart upload it does not have (`NoSuchUpload`):
 * an abort that gets it has nothing left to abort.
 */
const noSuchUploadCode = 10024;

const isNoSuchUpload = (error: Cloudflare.R2.R2Error) =>
  Predicate.hasProperty(error.cause, "code") && error.cause.code === noSuchUploadCode;

/** The `FileStore` over the bucket, through the Worker's binding. */
const fileStoreFromBucket = (bucket: Cloudflare.R2.ReadWriteBucketClient) =>
  FileStore.of({
    startUpload: (key) =>
      answerFailure(bucket.createMultipartUpload(key)).pipe(
        Effect.map((upload) => upload.uploadId),
      ),
    storePiece: ({ key, uploadId, piece, body, length }) =>
      answerFailure(
        bucket.resumeMultipartUpload(key, uploadId).pipe(
          // R2 needs the length of a streamed part: the fixed length stream
          // gives it, and fails the part when the body holds more or less.
          Effect.flatMap((upload) =>
            upload.uploadPart(piece, body.pipeThrough(new FixedLengthStream(length))),
          ),
        ),
      ).pipe(Effect.map((part) => part.etag)),
    finishUpload: ({ key, uploadId, pieces }) =>
      answerFailure(
        bucket
          .resumeMultipartUpload(key, uploadId)
          .pipe(
            Effect.flatMap((upload) =>
              upload.complete(pieces.map(({ piece, tag }) => ({ partNumber: piece, etag: tag }))),
            ),
          ),
      ).pipe(Effect.asVoid),
    abortUpload: ({ key, uploadId }) =>
      answerFailure(
        bucket.resumeMultipartUpload(key, uploadId).pipe(
          Effect.flatMap((upload) => upload.abort()),
          // Gone already: not a failure, and not logged as one.
          Effect.catchIf(isNoSuchUpload, () => Effect.void),
        ),
      ),
    put: (key, bytes) => answerFailure(bucket.put(key, bytes)).pipe(Effect.asVoid),
    read: (key, span) =>
      answerFailure(span === undefined ? bucket.get(key) : bucket.get(key, { range: span })).pipe(
        Effect.flatMap((object) => {
          if (object === null) {
            return Effect.succeedNone;
          }
          // The platform's own stream goes straight into the response, so
          // the Worker streams the file without touching each chunk.
          if (object.readable === undefined) {
            return Effect.die("The R2 binding gave no native body stream.");
          }
          return Effect.succeed(Option.some(object.readable));
        }),
      ),
    exists: (key) => answerFailure(bucket.head(key)).pipe(Effect.map((object) => object !== null)),
    remove: (keys) => (keys.length === 0 ? Effect.void : answerFailure(bucket.delete([...keys]))),
  });

/**
 * Declares the bucket, binds it to the Worker and returns the `FileStore`
 * over it, in either phase of the Worker's setup, as
 * `connectReleaseDownloads` does for the releases bucket.
 */
export const connectMessageFiles = (kind: ConnectedDatabaseKind) =>
  Effect.gen(function* () {
    const bucket = yield* declareMessageFilesBucket(kind);
    return fileStoreFromBucket(yield* Cloudflare.R2.ReadWriteBucket(bucket));
  });
