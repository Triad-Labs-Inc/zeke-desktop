import {
  cleanFileName,
  detectFileKind,
  detectMediaKind,
  fileKindSniffLength,
  fileNameProblem,
  type FileKind,
  type MediaKind,
  maxFileSize,
  pastedFileMaxSize,
  pieceLengthOf,
} from "@zeke/shared/messageFileRules";
import { Effect, Schema } from "effect";
import { constants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AttachmentSource } from "./attachmentLists.ts";

/**
 * Reading the files a person attaches, from the disk or from the
 * clipboard's bytes, without Electron. The window never names a path: the
 * main process's own file chooser gives paths, and so does the preload for
 * a file dropped or pasted (from the `File` object itself). Each path is
 * untrusted all the same: it must be an absolute path to a regular file
 * this user can read; links are followed to what they name; a folder is
 * refused. A file is only ever opened to read, a piece at a time, never
 * written or run.
 *
 * Nothing here logs: a path, a name and the bytes are the person's.
 */

/** What reading a path for an attachment found. */
export type CheckedPath =
  | {
      readonly kind: "file";
      readonly name: string;
      readonly size: number;
      readonly fileKind: FileKind | null;
      /** A video, a sound or a PDF its first bytes say (`detectMediaKind`); `null` for an image or any other. */
      readonly mediaKind: MediaKind | null;
      /** `null` for a file over `maxFileSize`, which is never read past its first bytes. */
      readonly source: AttachmentSource | null;
    }
  | { readonly kind: "folder" }
  | { readonly kind: "empty" }
  | { readonly kind: "unreadable" }
  /** Past the cap of `maxFilesPerMessage`, handed over unread: only counted. */
  | { readonly kind: "past-cap" };

/** The file of an attachment changed, went away or could not be read while it uploaded. */
export class SourceUnreadable extends Schema.TaggedError<
  SourceUnreadable,
  { readonly brand: unique symbol }
>()("SourceUnreadable", {}) {}

/**
 * Opens `filePath` to read, never blocking: a FIFO or a device put in the
 * file's place after it was checked would make a plain `open` wait for
 * ever. The handle must still be a regular file, checked on the handle
 * itself (not the name, which can change again); else it is closed and
 * this throws. The caller closes the handle.
 */
const openRegularFile = async (filePath: string): Promise<FileHandle> => {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error("not a file");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
};

/** The first bytes of the file at `realPath`, at most `fileKindSniffLength`. */
const firstBytesOf = async (realPath: string) => {
  const handle = await openRegularFile(realPath);
  try {
    const buffer = new Uint8Array(fileKindSniffLength);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

/**
 * Checks `rawPath` for an attachment: an absolute path to a regular file
 * this user can open to read, links followed. Its name is the last part of
 * the path the person chose (a link's own name), cleaned
 * ({@link usableFileName}). Never fails: what it cannot use it says.
 */
export const checkPath = (rawPath: string): Effect.Effect<CheckedPath> =>
  Effect.promise(async (): Promise<CheckedPath> => {
    if (rawPath.length === 0 || rawPath.includes("\0") || !path.isAbsolute(rawPath)) {
      return { kind: "unreadable" };
    }
    try {
      const realPath = await realpath(rawPath);
      const found = await stat(realPath);
      if (found.isDirectory()) {
        return { kind: "folder" };
      }
      if (!found.isFile()) {
        return { kind: "unreadable" };
      }
      if (found.size === 0) {
        return { kind: "empty" };
      }
      const first = await firstBytesOf(realPath);
      const fileKind = detectFileKind(first);
      return {
        kind: "file",
        name: usableFileName(path.basename(rawPath), fileKind),
        size: found.size,
        fileKind,
        mediaKind: fileKind === null ? detectMediaKind(first) : null,
        source:
          found.size > maxFileSize
            ? null
            : { kind: "path", path: realPath, size: found.size, modifiedAt: found.mtimeMs },
      };
    } catch {
      return { kind: "unreadable" };
    }
  });

/**
 * The name a file with no usable name of its own gets (nothing left once
 * cleaned, or only dots): named for its kind.
 */
export const fallbackFileName = (kind: FileKind | null) =>
  kind === null ? "Pasted file" : `Pasted image.${kind === "jpeg" ? "jpg" : kind}`;

/**
 * `name`, as the computer or the clipboard gave it, made into the name the
 * upload starts with: `cleanFileName` first (the base name, no direction
 * or zero-width characters, one plain space for each run of whitespace,
 * cut to the longest name keeping its extension), which leaves only an
 * empty name for the server to refuse; that one gets {@link fallbackFileName}.
 */
export const usableFileName = (name: string, kind: FileKind | null) => {
  const cleaned = cleanFileName(name);
  return fileNameProblem(cleaned) === undefined ? cleaned : fallbackFileName(kind);
};

/**
 * Bytes pasted from the clipboard (`size` of them, with `bytes` only when
 * they fit under `pastedFileMaxSize`), named `name` when the clipboard
 * gave a usable one. Pasted bytes are held in memory until uploaded, so
 * past `pastedFileMaxSize` (and within `maxFileSize`) they are not taken:
 * "unreadable", left out and counted. A file on the disk has no such cap.
 */
export const checkPasted = (name: string, size: number, bytes: Uint8Array | null): CheckedPath => {
  if (size === 0) {
    return { kind: "empty" };
  }
  const tooLarge = size > maxFileSize;
  if (!tooLarge && (size > pastedFileMaxSize || bytes === null || bytes.length !== size)) {
    return { kind: "unreadable" };
  }
  const first = bytes === null || tooLarge ? null : bytes.subarray(0, fileKindSniffLength);
  const fileKind = first === null ? null : detectFileKind(first);
  return {
    kind: "file",
    name: usableFileName(name, fileKind),
    size,
    fileKind,
    mediaKind: first === null || fileKind !== null ? null : detectMediaKind(first),
    source: tooLarge || bytes === null ? null : { kind: "bytes", bytes },
  };
};

/** A file on the disk as an attachment holds it. */
type PathSource = Extract<AttachmentSource, { readonly kind: "path" }>;

/**
 * `length` bytes of the file of `source` from `offset`, opened for this
 * read alone; `undefined` when it is no longer the size and age it had
 * when it was added, or ends early. Throws when it cannot be opened.
 */
const readUnchanged = async (
  source: PathSource,
  offset: number,
  length: number,
): Promise<Uint8Array | undefined> => {
  const handle = await openRegularFile(source.path);
  try {
    const now = await handle.stat();
    if (now.size !== source.size || now.mtimeMs !== source.modifiedAt) {
      return undefined;
    }
    const buffer = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
      if (bytesRead === 0) {
        return undefined;
      }
      read += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close();
  }
};

/**
 * Piece `piece` (from 1) of `source`, a file of `size` bytes sent in
 * pieces of `pieceSize`: exactly its length (`pieceLengthOf`). A file on
 * the disk is opened for this piece alone, and must still be the size and
 * age it had when it was added, or the upload would mix two versions of it.
 */
export const readPiece = (
  source: AttachmentSource,
  size: number,
  piece: number,
  pieceSize: number,
): Effect.Effect<Uint8Array, SourceUnreadable> => {
  const length = pieceLengthOf(size, piece, pieceSize);
  const offset = (piece - 1) * pieceSize;
  if (source.kind === "bytes") {
    return Effect.succeed(source.bytes.subarray(offset, offset + length));
  }
  return Effect.tryPromise({
    try: async () => {
      const bytes = await readUnchanged(source, offset, length);
      if (bytes === undefined) {
        throw new Error("changed");
      }
      return bytes;
    },
    catch: () => new SourceUnreadable(),
  });
};

/**
 * The whole of `source`, for the window to make an image's preview from;
 * `undefined` when it is larger than `maxSize` or can no longer be read
 * as it was.
 */
export const readWhole = (
  source: AttachmentSource,
  maxSize: number,
): Effect.Effect<Uint8Array | undefined> => {
  if (source.kind === "bytes") {
    return Effect.succeed(source.bytes.length > maxSize ? undefined : source.bytes);
  }
  if (source.size > maxSize) {
    return Effect.succeed(undefined);
  }
  return Effect.promise(() => readUnchanged(source, 0, source.size).catch(() => undefined));
};

/**
 * Whether `source` can still be read as it was when it was added, to
 * upload it again: pasted bytes always can; a file on the disk must still
 * open as a regular file of the size and age it had. Never fails.
 */
export const isSourceUnchanged = (source: AttachmentSource): Effect.Effect<boolean> => {
  if (source.kind === "bytes") {
    return Effect.succeed(true);
  }
  return Effect.promise(() =>
    readUnchanged(source, 0, 0).then(
      (bytes) => bytes !== undefined,
      () => false,
    ),
  );
};
