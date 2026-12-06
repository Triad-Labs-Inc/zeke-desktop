import { maxPreviewWrites } from "@zeke/shared/messageFileRules";
import { type WorkspaceIconKind, workspaceIconKinds } from "@zeke/shared/workspaceIcons";
import { Context, Effect, type Option, Schema } from "effect";
import type { ByteSpan } from "./byteSpans.ts";

/**
 * The bytes of message files: where the server keeps them, behind the one
 * interface the routes and the sweep use. It names no storage vendor:
 * `Server.ts` picks the implementation (`files/messageFilesBucket.ts`, an
 * R2 bucket), and tests provide an in-memory one.
 *
 * Keys are made from ids only ({@link fileKeys}), never from a file's
 * name. Which person may store or read which key is decided before any
 * call here, from our rows (`@zeke/db`'s `messageFiles.ts`): this service
 * checks nothing and trusts its caller.
 *
 * A file is stored as a multipart upload: started, its pieces stored one
 * by one (in any order, each replaceable), then finished; or aborted.
 *
 * Nothing here logs a key, a name or a byte: a failure is logged as a
 * fixed sentence, then answered as {@link FileStoreUnavailable}.
 */

/** Storing or reading a file failed. The routes answer 503. */
export class FileStoreUnavailable extends Schema.TaggedError<
  FileStoreUnavailable,
  { readonly brand: unique symbol }
>()("FileStoreUnavailable", {}) {}

/**
 * The most keys one {@link FileStore} `remove` call takes: R2's limit for
 * the Workers binding's `delete(keys)` is 1,000 keys a call. Callers
 * split larger removals; the tests' in-memory store refuses more.
 */
export const storeMaxKeysPerRemove = 1000;

/** One stored piece of an upload: its number, and the tag the store gave it. */
export interface StoredPiece {
  readonly piece: number;
  readonly tag: string;
}

/**
 * The keys of a file and of its previews. Each write of a preview has a
 * key of its own, by its number (1 to `maxPreviewWrites`, counted on the
 * row before it is stored), so a preview sent again never replaces bytes
 * a row names. `all` is every key a file can have, which a removal deletes.
 */
export const fileKeys = (workspaceId: string, fileId: string) => {
  const file = `files/${workspaceId}/${fileId}`;
  const preview = (number: number) => `${file}/preview/${number}`;
  const previews = Array.from({ length: maxPreviewWrites }, (_, index) => preview(index + 1));
  return { file, preview, previews, all: [file, ...previews] };
};

/**
 * The key of a custom emoji's image (`CustomEmoji.ts`): in the same store
 * as message files, under a prefix of its own, from ids only. An emoji's id
 * names one image for ever, so nothing is ever written over a ready one.
 */
export const customEmojiKey = (workspaceId: string, emojiId: string) =>
  `emoji/${workspaceId}/${emojiId}`;

/**
 * The key of a workspace's picture (`workspaceIconRoutes.ts`): in the same
 * store, under a prefix of its own, from ids only, a new `iconId` for every
 * picture so nothing is ever written over bytes a row names. It ends with
 * the picture's kind, which the server answers it as
 * ({@link workspaceIconKindOfKey}).
 */
export const workspaceIconKey = (workspaceId: string, iconId: string, kind: WorkspaceIconKind) =>
  `workspaces/${workspaceId}/icon/${iconId}.${kind}`;

/** The kind {@link workspaceIconKey} wrote at the end of `key`, or `undefined`. */
export const workspaceIconKindOfKey = (key: string): WorkspaceIconKind | undefined =>
  workspaceIconKinds.find((kind) => key.endsWith(`.${kind}`));

export class FileStore extends Context.Service<
  FileStore,
  {
    /** Starts a multipart upload of `key`, and answers its id. */
    readonly startUpload: (key: string) => Effect.Effect<string, FileStoreUnavailable>;

    /**
     * Stores piece `piece` of the upload `uploadId` of `key` from `body`,
     * which must hold exactly `length` bytes (the store fails otherwise),
     * and answers the piece's tag. Storing a piece again replaces it. The
     * body is streamed through, never held whole.
     */
    readonly storePiece: (input: {
      readonly key: string;
      readonly uploadId: string;
      readonly piece: number;
      readonly body: ReadableStream<Uint8Array>;
      readonly length: number;
    }) => Effect.Effect<string, FileStoreUnavailable>;

    /** Finishes the upload `uploadId` of `key` from its pieces: the file then exists. */
    readonly finishUpload: (input: {
      readonly key: string;
      readonly uploadId: string;
      readonly pieces: ReadonlyArray<StoredPiece>;
    }) => Effect.Effect<void, FileStoreUnavailable>;

    /**
     * Aborts the upload `uploadId` of `key`, throwing its pieces away. One
     * already finished or aborted succeeds, as with R2 (and so does one R2
     * answers "no such upload" for: there is nothing left to abort).
     */
    readonly abortUpload: (input: {
      readonly key: string;
      readonly uploadId: string;
    }) => Effect.Effect<void, FileStoreUnavailable>;

    /** Stores `bytes` as `key` whole: a preview. */
    readonly put: (key: string, bytes: Uint8Array) => Effect.Effect<void, FileStoreUnavailable>;

    /**
     * The bytes of `key`, or of its `span`, streamed: `None` when nothing
     * is stored there.
     */
    readonly read: (
      key: string,
      span: ByteSpan | undefined,
    ) => Effect.Effect<Option.Option<ReadableStream<Uint8Array>>, FileStoreUnavailable>;

    /** Whether something is stored at `key`, asked without reading it. */
    readonly exists: (key: string) => Effect.Effect<boolean, FileStoreUnavailable>;

    /**
     * Deletes `keys`, at most {@link storeMaxKeysPerRemove}; a key with
     * nothing stored is fine.
     */
    readonly remove: (keys: ReadonlyArray<string>) => Effect.Effect<void, FileStoreUnavailable>;
  }
>()("@zeke/server/FileStore") {
  /**
   * For a server without a database, which has no files: every call fails.
   * The routes never get this far there, since `Workspaces.memberOf`
   * answers first.
   */
  static readonly unavailable = FileStore.of({
    startUpload: () => Effect.fail(new FileStoreUnavailable()),
    storePiece: () => Effect.fail(new FileStoreUnavailable()),
    finishUpload: () => Effect.fail(new FileStoreUnavailable()),
    abortUpload: () => Effect.fail(new FileStoreUnavailable()),
    put: () => Effect.fail(new FileStoreUnavailable()),
    read: () => Effect.fail(new FileStoreUnavailable()),
    exists: () => Effect.fail(new FileStoreUnavailable()),
    remove: () => Effect.fail(new FileStoreUnavailable()),
  });
}
