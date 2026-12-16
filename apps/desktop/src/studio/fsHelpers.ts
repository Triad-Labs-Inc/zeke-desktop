import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  type Stats,
} from "node:fs";
import { type FileHandle, link, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { assertContainedPath, StudioPathContainmentError } from "./pathContainment.ts";

/**
 * Shared low-level symlink-safe filesystem and handle-bound async copy
 * primitives for Electron main and the Studio runner.
 *
 * Plain Node/TypeScript with zero Electron, Effect, or `node:sqlite` imports.
 */

export const studioMaxFileBytes = 256 * 1024 * 1024;

export class StudioFileTooLargeError extends Error {
  readonly _tag = "StudioFileTooLargeError";
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(params: { readonly sizeBytes: number; readonly maxBytes: number }) {
    super(`File size (${params.sizeBytes} bytes) exceeds the ${params.maxBytes}-byte limit.`);
    this.name = "StudioFileTooLargeError";
    this.sizeBytes = params.sizeBytes;
    this.maxBytes = params.maxBytes;
  }
}

const safeIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export const isSafeIdSegment = (segment: string): boolean => safeIdPattern.test(segment);

export const assertSafeIdSegment = (segment: string, label: string): string => {
  if (!isSafeIdSegment(segment)) {
    throw new StudioPathContainmentError({
      reason: "invalid_id",
      message: `Invalid Studio ${label} identifier.`,
    });
  }
  return segment;
};

const errnoCodeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";

const isErrno = (error: unknown, code: string): boolean => errnoCodeOf(error) === code;

/** `lstatSync` that returns `undefined` only on `ENOENT` (never follows symlinks). */
export const lstatIfExists = (filePath: string): Stats | undefined => {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
};

/** Opens an existing directory without following symlinks and hardens its POSIX mode. */
export const chmodDirNoFollow = (dirPath: string, mode: number): void => {
  if (process.platform === "win32") {
    return;
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, flags);
    fchmodSync(fd, mode);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Symlinks are not permitted as managed Studio directories.",
      });
    }
    if (isErrno(error, "ENOTDIR") || isErrno(error, "ENOENT")) {
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Managed Studio directory is missing or not a directory.",
      });
    }
    throw error;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
};

const regularFileOpenFlags =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Opens an existing regular file without following a leaf symlink (`O_NOFOLLOW`)
 * and without blocking on FIFOs (`O_NONBLOCK`), returning the file descriptor
 * and verified `fstatSync` metadata.
 */
export const openFileNoFollow = (
  filePath: string,
): { readonly fd: number; readonly stat: Stats } => {
  let fd: number;
  try {
    fd = openSync(filePath, regularFileOpenFlags);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Symlinks are not permitted where a regular Studio file is expected.",
      });
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Expected a regular file.",
      });
    }
    return { fd, stat };
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed or invalid.
    }
    throw error;
  }
};

const openFileNoFollowAsync = async (
  filePath: string,
): Promise<{ readonly handle: FileHandle; readonly stat: Stats }> => {
  let handle: FileHandle;
  try {
    handle = await open(filePath, regularFileOpenFlags);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Symlinks are not permitted where a regular Studio file is expected.",
      });
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Expected a regular file.",
      });
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
};

const copyChunkBytes = 256 * 1024;

export interface ExpectedFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface CopyFileSafeAsyncOptions {
  readonly mode?: number;
  readonly maxBytes?: number;
  /** When set, verifies the `O_NOFOLLOW`-opened source handle still matches this `(dev, ino)` before copying. */
  readonly expectedIdentity?: ExpectedFileIdentity;
}

export interface CopyFileUniqueOptions extends CopyFileSafeAsyncOptions {
  readonly maxCollisionAttempts?: number;
}

export interface CopyFileUniqueResult {
  readonly fileName: string;
  readonly dstPath: string;
  readonly sizeBytes: number;
}

const defaultMaxCollisionAttempts = 1000;

const writeAllBytes = async (
  handle: FileHandle,
  buffer: Uint8Array,
  length: number,
): Promise<void> => {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(buffer, offset, length - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write while copying Studio file.");
    }
    offset += bytesWritten;
  }
};

/**
 * Stages a copy into a private `.tmp-*` file inside `dstDir` while keeping the
 * `O_NOFOLLOW | O_NONBLOCK` source handle open throughout the copy. Never
 * reopens `srcPath` by pathname, closing the symlink-replacement TOCTOU window,
 * and enforces `maxBytes` continuously as bytes are streamed.
 */
const stageVerifiedCopyAsync = async (
  srcPath: string,
  dstDir: string,
  options?: CopyFileSafeAsyncOptions,
): Promise<{ readonly tmpPath: string; readonly sizeBytes: number }> => {
  const mode = options?.mode ?? 0o600;
  const maxBytes = options?.maxBytes ?? studioMaxFileBytes;

  const src = await openFileNoFollowAsync(srcPath);
  let dstHandle: FileHandle | undefined;
  let tmpPath: string | undefined;
  try {
    if (
      options?.expectedIdentity !== undefined &&
      (src.stat.dev !== options.expectedIdentity.dev ||
        src.stat.ino !== options.expectedIdentity.ino)
    ) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Source file changed while preparing copy.",
      });
    }
    if (src.stat.size > maxBytes) {
      throw new StudioFileTooLargeError({ sizeBytes: src.stat.size, maxBytes });
    }

    await mkdir(dstDir, { recursive: true, mode: 0o700 });
    tmpPath = path.join(dstDir, `.tmp-${randomUUID()}`);
    const dstFlags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    dstHandle = await open(tmpPath, dstFlags, mode);

    const buffer = Buffer.allocUnsafe(Math.min(copyChunkBytes, Math.max(1, maxBytes)));
    let totalBytes = 0;
    while (true) {
      const { bytesRead } = await src.handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new StudioFileTooLargeError({ sizeBytes: totalBytes, maxBytes });
      }
      await writeAllBytes(dstHandle, buffer, bytesRead);
    }

    if (process.platform !== "win32") {
      await dstHandle.chmod(mode);
    }
    await dstHandle.close();
    dstHandle = undefined;

    return { tmpPath, sizeBytes: totalBytes };
  } catch (error) {
    if (dstHandle !== undefined) {
      await dstHandle.close().catch(() => undefined);
    }
    if (tmpPath !== undefined) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await src.handle.close().catch(() => undefined);
  }
};

/**
 * Asynchronous handle-bound copy running on Node's libuv thread pool so large
 * copies never block Electron's main event loop and can never follow a
 * replacement symlink swapped in at `srcPath` after validation.
 */
export const copyFileSafeAsync = async (
  srcPath: string,
  dstPath: string,
  options?: CopyFileSafeAsyncOptions,
): Promise<{ readonly sizeBytes: number }> => {
  const { tmpPath, sizeBytes } = await stageVerifiedCopyAsync(
    srcPath,
    path.dirname(dstPath),
    options,
  );
  try {
    await rename(tmpPath, dstPath);
    return { sizeBytes };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

/**
 * Atomically publishes a handle-bound verified copy into `dstDir` without ever
 * overwriting an existing file (eliminating concurrent rename races and
 * symlink-replacement TOCTOU).
 *
 * Streams directly from an open `O_NOFOLLOW | O_NONBLOCK` source handle into a
 * private `O_CREAT | O_EXCL | O_NOFOLLOW` `.tmp-*` file while enforcing
 * `maxBytes`, then links to `baseName` (or `base-2.ext`, `base-3.ext`, ...)
 * via `fs.promises.link` retrying on `EEXIST`.
 */
export const copyFileUniqueAsync = async (
  srcPath: string,
  dstDir: string,
  baseName: string,
  options?: CopyFileUniqueOptions,
): Promise<CopyFileUniqueResult> => {
  if (
    baseName.length === 0 ||
    baseName.includes("\0") ||
    baseName.includes("/") ||
    baseName.includes("\\") ||
    baseName === "." ||
    baseName === ".."
  ) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Destination filename must be a single path segment.",
    });
  }

  const maxAttempts = Math.max(
    1,
    Math.floor(options?.maxCollisionAttempts ?? defaultMaxCollisionAttempts),
  );
  const { tmpPath, sizeBytes } = await stageVerifiedCopyAsync(srcPath, dstDir, options);
  try {
    const ext = path.extname(baseName);
    const stem = ext.length > 0 ? baseName.slice(0, -ext.length) : baseName;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const fileName = attempt === 1 ? baseName : `${stem}-${attempt}${ext}`;
      const dstPath = assertContainedPath(dstDir, fileName, { allowNonExistent: true });
      try {
        await link(tmpPath, dstPath);
        return { fileName, dstPath, sizeBytes };
      } catch (error) {
        if (isErrno(error, "EEXIST")) {
          continue;
        }
        throw error;
      }
    }
    throw new Error(
      `Unable to allocate a unique filename for "${baseName}" after ${maxAttempts} attempts.`,
    );
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
};

/**
 * Resolves an attachment `relativePath` (`imports/<importId>/<name>`) strictly
 * inside `importsRootDir`, verifying it is an existing regular non-symlink file.
 */
export const resolveContainedImportFile = (
  importsRootDir: string,
  relativePath: string,
): string | null => {
  if (!relativePath.startsWith("imports/")) {
    return null;
  }
  const relInsideImports = relativePath.slice("imports/".length);
  if (relInsideImports.length === 0 || path.isAbsolute(relInsideImports)) {
    return null;
  }
  const segments = relInsideImports.split("/");
  if (segments.length < 2) {
    return null;
  }
  const importId = segments[0] ?? "";
  try {
    assertSafeIdSegment(importId, "import");
    const rootStat = lstatIfExists(importsRootDir);
    if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return null;
    }
    const verified = assertContainedPath(importsRootDir, relInsideImports);
    const stat = lstatIfExists(verified);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    return verified;
  } catch {
    return null;
  }
};

/**
 * Verifies that every attachment ref submitted with a run points to an
 * existing regular file strictly contained inside the scope's `imports/` folder.
 */
export const areRunAttachmentsContainedInImports = (
  importsRootDir: string,
  attachments: ReadonlyArray<{ readonly relativePath: string }>,
): boolean =>
  attachments.every((att) => resolveContainedImportFile(importsRootDir, att.relativePath) !== null);
