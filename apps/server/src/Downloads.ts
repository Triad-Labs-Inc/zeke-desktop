import { Context, Effect, type Option, Schema } from "effect";

/** Bytes of a stored file: `length` bytes from `offset`, inside the file. */
export interface ByteSpan {
  readonly offset: number;
  readonly length: number;
}

/** What reading a stored file found. */
export type StoredFileRead =
  | { readonly outcome: "missing" }
  /** The request's `If-*` headers ruled the body out; see `preconditionStatusOf`. */
  | { readonly outcome: "preconditionFailed"; readonly etag: string }
  | {
      readonly outcome: "found";
      /** The file's entity tag, quoted, as HTTP writes it. */
      readonly etag: string;
      /** The size of the whole file, whatever span was read. */
      readonly size: number;
      /** The bytes asked for, streamed: the whole file or the span. */
      readonly body: ReadableStream<Uint8Array>;
    };

/** Reading the stored files failed. The routes answer 503. */
export class DownloadsUnavailable extends Schema.TaggedError<
  DownloadsUnavailable,
  { readonly brand: unique symbol }
>()("DownloadsUnavailable", {}) {}

const downloadsUnavailable = new DownloadsUnavailable();

/**
 * The desktop app's published files: the disk images, the update archives
 * and the update feed, by their bucket keys (`downloads/downloadFiles.ts`).
 * It names no storage vendor: `Server.ts` picks the implementation
 * (`downloads/releasesBucket.ts`), and tests provide their own.
 *
 * Only the deployed production server has them; on any other server the
 * download routes answer 404 as for any unknown path.
 */
export class Downloads extends Context.Service<
  Downloads,
  {
    /** Whether this server serves downloads at all. */
    readonly available: boolean;

    /** The size of a stored file, or `None` when there is none. */
    readonly sizeOf: (key: string) => Effect.Effect<Option.Option<number>, DownloadsUnavailable>;

    /**
     * Reads a stored file, or the `span` of it, unless `conditions` (the
     * request's `If-Match`, `If-None-Match`, `If-Modified-Since` and
     * `If-Unmodified-Since`) rule it out. The body is streamed, never held.
     */
    readonly read: (
      key: string,
      request: { readonly conditions: Headers; readonly span: ByteSpan | undefined },
    ) => Effect.Effect<StoredFileRead, DownloadsUnavailable>;

    /** A small stored file as text, or `None` when there is none. */
    readonly readText: (key: string) => Effect.Effect<Option.Option<string>, DownloadsUnavailable>;
  }
>()("@zeke/server/Downloads") {
  /** For a server without the releases bucket: every stage but the deployed `prod`. */
  static readonly unavailable = Downloads.of({
    available: false,
    sizeOf: () => Effect.fail(downloadsUnavailable),
    read: () => Effect.fail(downloadsUnavailable),
    readText: () => Effect.fail(downloadsUnavailable),
  });
}
