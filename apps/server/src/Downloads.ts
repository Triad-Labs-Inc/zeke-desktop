import { Context, type Effect, Option, Schema } from "effect";

/** Bytes of a stored file: `length` bytes from `offset`, inside the file. */
export interface ByteSpan {
  readonly offset: number;
  readonly length: number;
}

/** What the store knows of a file without reading it. */
export interface StoredFile {
  /** The file's entity tag, quoted and strong, as HTTP writes it. */
  readonly etag: string;
  /** The size of the whole file. */
  readonly size: number;
}

/** A stored file being read. */
export interface StoredFileBody extends StoredFile {
  /** The bytes asked for, streamed: the whole file or the span. */
  readonly body: ReadableStream<Uint8Array>;
}

/** Reading the stored files failed. The routes answer 503. */
export class DownloadsUnavailable extends Schema.TaggedError<
  DownloadsUnavailable,
  { readonly brand: unique symbol }
>()("DownloadsUnavailable", {}) {}

/** The desktop app's published files, by their bucket keys (`macBucketKeyOf` in `@zeke/shared`). */
export interface ReleaseFiles {
  /** The entity tag and size of a stored file, or `None` when there is none. */
  readonly stat: (key: string) => Effect.Effect<Option.Option<StoredFile>, DownloadsUnavailable>;

  /**
   * Reads a stored file, or the `span` of it, only while it is still the
   * file `etag` tags: `None` when it was replaced or deleted since that tag
   * was read. The body is streamed, never held.
   */
  readonly read: (
    key: string,
    version: { readonly etag: string; readonly span: ByteSpan | undefined },
  ) => Effect.Effect<Option.Option<StoredFileBody>, DownloadsUnavailable>;

  /**
   * A small stored file as text, or `None` when there is none. A file
   * larger than `maxBytes` is not read: it fails as unavailable.
   */
  readonly readText: (
    key: string,
    maxBytes: number,
  ) => Effect.Effect<Option.Option<string>, DownloadsUnavailable>;
}

/**
 * The desktop app's downloads: the disk images, the update archives and the
 * update feed. It names no storage vendor: `Server.ts` picks the
 * implementation (`downloads/releasesBucket.ts`), and tests provide their
 * own.
 *
 * Only the deployed production server has them; on any other server it is
 * `None`, and the download routes answer 404 as for any unknown path.
 */
export class Downloads extends Context.Service<Downloads, Option.Option<ReleaseFiles>>()(
  "@zeke/server/Downloads",
) {
  /** For a server without the releases bucket: every stage but the deployed `prod`. */
  static readonly none = Downloads.of(Option.none());
}
