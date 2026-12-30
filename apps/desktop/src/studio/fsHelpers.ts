import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  type Dirent,
  type Stats,
  unlinkSync,
} from "node:fs";
import {
  copyFile,
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import {
  assertContainedPath,
  type ContainmentRoot,
  StudioPathContainmentError,
  verifyContainmentRoot,
} from "./pathContainment.ts";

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
 * Verifies post-open that `filePath` still resolves strictly inside
 * `containmentRoot` without any symlink on any ancestor or leaf component AND
 * points to the exact same `(dev, ino)` inode as the already-open descriptor.
 */
const verifyOpenedFileContainment = (
  containmentRoot: ContainmentRoot,
  filePath: string,
  openedStat: Stats,
): void => {
  const verified = assertContainedPath(containmentRoot, filePath, { rejectSymlinks: true });
  const afterStat = lstatIfExists(verified);
  if (
    afterStat === undefined ||
    afterStat.isSymbolicLink() ||
    !afterStat.isFile() ||
    afterStat.dev !== openedStat.dev ||
    afterStat.ino !== openedStat.ino
  ) {
    throw new StudioPathContainmentError({
      reason: "symlink_rejected",
      message: "File path or ancestor changed during open.",
    });
  }
};

export interface OpenFileNoFollowOptions {
  readonly containmentRoot?: ContainmentRoot;
  readonly expectedIdentity?: ExpectedFileIdentity;
}

/**
 * Opens an existing regular file without following a leaf symlink (`O_NOFOLLOW`)
 * and without blocking on FIFOs (`O_NONBLOCK`), returning the file descriptor
 * and verified `fstatSync` metadata. When `containmentRoot` is provided, also
 * enforces pre- and post-open ancestor-symlink containment + `(dev, ino)` match.
 */
export const openFileNoFollow = (
  filePath: string,
  options?: OpenFileNoFollowOptions,
): { readonly fd: number; readonly stat: Stats } => {
  if (options?.containmentRoot !== undefined) {
    assertContainedPath(options.containmentRoot, filePath, { rejectSymlinks: true });
  }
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
    if (options?.containmentRoot !== undefined) {
      verifyOpenedFileContainment(options.containmentRoot, filePath, stat);
    }
    if (
      options?.expectedIdentity !== undefined &&
      (stat.dev !== options.expectedIdentity.dev || stat.ino !== options.expectedIdentity.ino)
    ) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Source file changed while opening.",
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

export const openFileNoFollowAsync = async (
  filePath: string,
  options?: OpenFileNoFollowOptions,
): Promise<{ readonly handle: FileHandle; readonly stat: Stats }> => {
  if (options?.containmentRoot !== undefined) {
    assertContainedPath(options.containmentRoot, filePath, { rejectSymlinks: true });
  }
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
    if (options?.containmentRoot !== undefined) {
      verifyOpenedFileContainment(options.containmentRoot, filePath, stat);
    }
    if (
      options?.expectedIdentity !== undefined &&
      (stat.dev !== options.expectedIdentity.dev || stat.ino !== options.expectedIdentity.ino)
    ) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Source file changed while opening.",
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

export interface HashedFileResult {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly hashStartedAtMs: number;
  readonly sizeMatchedStat: boolean;
}

/**
 * Streams a regular file (opened with `O_NOFOLLOW | O_NONBLOCK`) on Node's
 * libuv thread pool to compute its SHA-256 digest without blocking Electron's
 * main event loop or following symlinks/FIFOs.
 */
export const sha256FileNoFollowAsync = async (
  filePath: string,
  maxBytes: number = studioMaxFileBytes,
  options?: OpenFileNoFollowOptions,
): Promise<HashedFileResult> => {
  const hashStartedAtMs = Date.now();
  const { fd, stat } = openFileNoFollow(filePath, options);
  if (stat.size > maxBytes) {
    closeSync(fd);
    throw new StudioFileTooLargeError({ sizeBytes: stat.size, maxBytes });
  }
  const hash = createHash("sha256");
  let total = 0;
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    throw error;
  }
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new StudioFileTooLargeError({ sizeBytes: total, maxBytes });
    }
    hash.update(buf);
  }
  return {
    sha256: hash.digest("hex"),
    sizeBytes: total,
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    hashStartedAtMs,
    sizeMatchedStat: total === stat.size,
  };
};

export interface CopyFileSafeAsyncOptions {
  readonly mode?: number;
  readonly maxBytes?: number;
  /** When set, verifies `srcPath` stays strictly inside this root without ancestor symlinks before and after open. */
  readonly sourceContainmentRoot?: string;
  /** When set, verifies the `O_NOFOLLOW`-opened source handle still matches this `(dev, ino)` before copying. */
  readonly expectedIdentity?: ExpectedFileIdentity;
  /** When set, verifies the copied bytes match this SHA-256 hex digest before atomic publish. */
  readonly expectedSha256?: string;
  /** When `true`, re-reads and hashes the staged temp file on disk before atomic publish. */
  readonly verifyReadBack?: boolean;
  /**
   * When `true` and `expectedSha256` is supplied, attempts APFS/reflink CoW cloning
   * (`COPYFILE_FICLONE_FORCE | COPYFILE_EXCL`) first with mandatory `(dev, ino)`,
   * `maxBytes`, and SHA-256 read-back verification before falling back to the
   * handle-bound `O_NOFOLLOW | O_NONBLOCK` streaming copy.
   */
  readonly preferCoW?: boolean;
  /** Optional containment root that `dstDir` and published paths must remain inside (rejecting symlinks). */
  readonly destinationContainmentRoot?: string;
  /** Optional abort signal checked before and during streaming copy chunks. */
  readonly signal?: AbortSignal;
  /** Optional clone override used by tests to exercise CoW fallback deterministically. */
  readonly cowCloneFn?: (src: string, dst: string, flags: number) => Promise<void>;
}

export interface CopyFileUniqueOptions extends CopyFileSafeAsyncOptions {
  readonly maxCollisionAttempts?: number;
}

export interface CopyFileUniqueResult {
  readonly fileName: string;
  readonly dstPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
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

const chmodFileNoFollowAsync = async (filePath: string, mode: number): Promise<void> => {
  if (process.platform === "win32") {
    return;
  }
  const opened = await openFileNoFollowAsync(filePath);
  try {
    await opened.handle.chmod(mode);
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
};

const matchesIdentity = (stat: Stats | undefined, expected: ExpectedFileIdentity): boolean =>
  stat !== undefined &&
  !stat.isSymbolicLink() &&
  stat.isFile() &&
  stat.dev === expected.dev &&
  stat.ino === expected.ino;

/**
 * Attempts a copy-on-write reflink clone (`COPYFILE_FICLONE_FORCE | COPYFILE_EXCL`)
 * while the caller holds `srcStat`'s open `O_NOFOLLOW | O_NONBLOCK` handle.
 *
 * Always performs mandatory `O_NOFOLLOW` SHA-256 read-back verification against
 * `expectedSha256`, enforces `maxBytes`, and re-verifies source `(dev, ino)`
 * before returning. Returns `null` on unsupported filesystems or races so the
 * caller cleanly falls back to handle-bound streaming from the open descriptor.
 */
const tryStageCoWCloneAsync = async (args: {
  readonly srcPath: string;
  readonly srcStat: Stats;
  readonly dstDir: string;
  readonly mode: number;
  readonly maxBytes: number;
  readonly expectedSha256: string;
  readonly cowCloneFn?: (src: string, dst: string, flags: number) => Promise<void>;
}): Promise<{
  readonly tmpPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly usedCoW: true;
} | null> => {
  const { srcPath, srcStat, dstDir, mode, maxBytes, expectedSha256 } = args;
  // Strictly require COPYFILE_FICLONE_FORCE so copyFile never falls back to a path-based full copy.
  const cloneFlag = constants.COPYFILE_FICLONE_FORCE ?? 0;
  if (cloneFlag === 0 && args.cowCloneFn === undefined) {
    return null;
  }
  const srcIdentity: ExpectedFileIdentity = { dev: srcStat.dev, ino: srcStat.ino };
  const tmpPath = path.join(dstDir, `.tmp-${randomUUID()}`);
  const flags = cloneFlag | (constants.COPYFILE_EXCL ?? 0);
  const cloneFn = args.cowCloneFn ?? copyFile;
  try {
    if (!matchesIdentity(lstatIfExists(srcPath), srcIdentity)) {
      return null;
    }
    await cloneFn(srcPath, tmpPath, flags);
    const clonedStat = lstatIfExists(tmpPath);
    let currentMode = clonedStat !== undefined ? clonedStat.mode & 0o7777 : -1;
    // Ensure owner-read before hashing only if the cloned file lacks owner-read permission.
    if (process.platform !== "win32" && (currentMode < 0 || (currentMode & 0o400) === 0)) {
      const readableMode = mode | 0o400;
      await chmodFileNoFollowAsync(tmpPath, readableMode);
      currentMode = readableMode & 0o7777;
    }
    const readBack = await sha256FileNoFollowAsync(tmpPath, maxBytes);
    if (
      readBack.sha256 !== expectedSha256 ||
      readBack.sizeBytes > maxBytes ||
      !matchesIdentity(lstatIfExists(srcPath), srcIdentity)
    ) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      return null;
    }
    if (process.platform !== "win32" && currentMode !== (mode & 0o7777)) {
      await chmodFileNoFollowAsync(tmpPath, mode);
    }
    return { tmpPath, sizeBytes: readBack.sizeBytes, sha256: readBack.sha256, usedCoW: true };
  } catch {
    // Any clone failure falls back cleanly to verified handle-bound streaming from the open descriptor.
    await rm(tmpPath, { force: true }).catch(() => undefined);
    return null;
  }
};

/**
 * Stages a copy into a private `.tmp-*` file inside `dstDir` while keeping the
 * `O_NOFOLLOW | O_NONBLOCK` source handle open throughout the copy. When
 * `preferCoW` + `expectedSha256` are provided, attempts a verified CoW reflink
 * first and falls back transparently to handle-bound streaming on unsupported
 * filesystems without ever following symlinks or bypassing `maxBytes`.
 */
const stageVerifiedCopyAsync = async (
  srcPath: string,
  dstDir: string,
  options?: CopyFileSafeAsyncOptions,
): Promise<{
  readonly tmpPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly usedCoW: boolean;
}> => {
  const mode = options?.mode ?? 0o600;
  const maxBytes = options?.maxBytes ?? studioMaxFileBytes;
  const throwIfAborted = (): void => {
    if (options?.signal?.aborted) {
      throw new Error("Copy aborted.");
    }
  };
  throwIfAborted();

  const src = await openFileNoFollowAsync(srcPath, {
    ...(options?.sourceContainmentRoot !== undefined
      ? { containmentRoot: options.sourceContainmentRoot }
      : {}),
    ...(options?.expectedIdentity !== undefined
      ? { expectedIdentity: options.expectedIdentity }
      : {}),
  });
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

    if (options?.destinationContainmentRoot !== undefined) {
      assertContainedPath(options.destinationContainmentRoot, dstDir, {
        allowNonExistent: true,
        rejectSymlinks: true,
      });
    }
    await mkdir(dstDir, { recursive: true, mode: 0o700 });
    if (options?.destinationContainmentRoot !== undefined) {
      assertContainedPath(options.destinationContainmentRoot, dstDir, {
        rejectSymlinks: true,
      });
    }

    if (options?.preferCoW === true && options.expectedSha256 !== undefined) {
      const cloned = await tryStageCoWCloneAsync({
        srcPath,
        srcStat: src.stat,
        dstDir,
        mode,
        maxBytes,
        expectedSha256: options.expectedSha256,
        ...(options.cowCloneFn !== undefined ? { cowCloneFn: options.cowCloneFn } : {}),
      });
      if (cloned !== null) {
        return cloned;
      }
    }

    tmpPath = path.join(dstDir, `.tmp-${randomUUID()}`);
    const dstFlags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    // Keep staged file owner-readable while hashing if read-back verification is requested.
    const stageMode = options?.verifyReadBack === true ? mode | 0o400 : mode;
    dstHandle = await open(tmpPath, dstFlags, stageMode);

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(copyChunkBytes, Math.max(1, maxBytes)));
    let totalBytes = 0;
    while (true) {
      throwIfAborted();
      const { bytesRead } = await src.handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      throwIfAborted();
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new StudioFileTooLargeError({ sizeBytes: totalBytes, maxBytes });
      }
      hash.update(buffer.subarray(0, bytesRead));
      await writeAllBytes(dstHandle, buffer, bytesRead);
    }
    throwIfAborted();

    const sha256 = hash.digest("hex");
    if (options?.expectedSha256 !== undefined && sha256 !== options.expectedSha256) {
      throw new Error("Source file content changed while copying.");
    }

    if (process.platform !== "win32") {
      await dstHandle.chmod(stageMode);
    }
    await dstHandle.close();
    dstHandle = undefined;

    if (options?.verifyReadBack === true) {
      const readBack = await sha256FileNoFollowAsync(tmpPath, maxBytes);
      if (readBack.sizeBytes !== totalBytes || readBack.sha256 !== sha256) {
        throw new Error("Copied Studio file failed read-back integrity verification.");
      }
      if (process.platform !== "win32" && mode !== stageMode) {
        await chmodFileNoFollowAsync(tmpPath, mode);
      }
    }

    return { tmpPath, sizeBytes: totalBytes, sha256, usedCoW: false };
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
): Promise<{ readonly sizeBytes: number; readonly sha256: string; readonly usedCoW: boolean }> => {
  const { tmpPath, sizeBytes, sha256, usedCoW } = await stageVerifiedCopyAsync(
    srcPath,
    path.dirname(dstPath),
    options,
  );
  try {
    await rename(tmpPath, dstPath);
    return { sizeBytes, sha256, usedCoW };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

/**
 * Stages a verified handle-bound copy into a private `.tmp-*` file inside
 * `dstDir` and returns its path so the caller can commit SQLite metadata before
 * atomically publishing via `rename`. Caller must unlink `tmpPath` on error.
 */
export const stageVerifiedCopyToDirAsync = (
  srcPath: string,
  dstDir: string,
  options?: CopyFileSafeAsyncOptions,
): Promise<{
  readonly tmpPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly usedCoW: boolean;
}> => stageVerifiedCopyAsync(srcPath, dstDir, options);

/**
 * Atomically publishes a handle-bound verified copy to the exact path `dstPath`
 * without ever overwriting an existing file (`link` fails with `EEXIST`).
 */
export const copyFileExclusiveAsync = async (
  srcPath: string,
  dstPath: string,
  options?: CopyFileSafeAsyncOptions,
): Promise<{ readonly sizeBytes: number; readonly sha256: string; readonly usedCoW: boolean }> => {
  const { tmpPath, sizeBytes, sha256, usedCoW } = await stageVerifiedCopyAsync(
    srcPath,
    path.dirname(dstPath),
    options,
  );
  try {
    if (options?.destinationContainmentRoot !== undefined) {
      assertContainedPath(options.destinationContainmentRoot, dstPath, {
        allowNonExistent: true,
        rejectSymlinks: true,
      });
    }
    await link(tmpPath, dstPath);
    return { sizeBytes, sha256, usedCoW };
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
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
  const { tmpPath, sizeBytes, sha256 } = await stageVerifiedCopyAsync(srcPath, dstDir, options);
  try {
    if (options?.destinationContainmentRoot !== undefined) {
      assertContainedPath(options.destinationContainmentRoot, dstDir, {
        rejectSymlinks: true,
      });
    }
    const ext = path.extname(baseName);
    const stem = ext.length > 0 ? baseName.slice(0, -ext.length) : baseName;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const fileName = attempt === 1 ? baseName : `${stem}-${attempt}${ext}`;
      const dstPath = assertContainedPath(dstDir, fileName, { allowNonExistent: true });
      try {
        await link(tmpPath, dstPath);
        return { fileName, dstPath, sizeBytes, sha256 };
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

/** Lets a long pass give the main thread back between its steps, once it held it for `sliceMillis`. */
export const makeBreather = (sliceMillis = 8): (() => Promise<void>) => {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < sliceMillis) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = performance.now();
  };
};

/**
 * The names Studio gives the copies it is still writing, and gave them in every
 * release so far. A person's own file of the very same name can't be told apart.
 */
const staleTempFileName =
  /^\.tmp-(?:staged-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Removes the temp files a crash left inside `rootDir` and at most `maxDepth`
 * folders below it, without ever following symlinks. When `boundaryRoot` is
 * supplied, verifies every ancestor between `boundaryRoot` and each deleted file
 * is symlink-free and unlinks only the verified regular file.
 * Once `signal` aborts it removes nothing more, so it can't take the files of
 * work that begins after it was stopped.
 */
export const cleanupStaleTempFiles = async (
  rootDir: string,
  options: {
    readonly maxDepth: number;
    readonly boundaryRoot?: ContainmentRoot;
    readonly signal?: AbortSignal;
  },
): Promise<number> => {
  const { maxDepth, signal } = options;
  const containmentRoot = options.boundaryRoot ?? verifyContainmentRoot(rootDir);
  const breathe = makeBreather();
  let removed = 0;

  const removeStale = (filePath: string): void => {
    try {
      const stat = lstatIfExists(filePath);
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
        return;
      }
      const verifiedFile = assertContainedPath(containmentRoot, filePath, { rejectSymlinks: true });
      if (matchesIdentity(lstatIfExists(verifiedFile), stat)) {
        unlinkSync(verifiedFile);
        removed += 1;
      }
    } catch {
      // Best-effort sweep.
    }
  };

  const walk = async (dir: string, depth: number): Promise<void> => {
    let verifiedDir: string;
    let entries: ReadonlyArray<Dirent>;
    try {
      verifiedDir = assertContainedPath(containmentRoot, dir, { rejectSymlinks: true });
      entries = await readdir(verifiedDir, { withFileTypes: true });
    } catch {
      return;
    }
    // A checkout is a person's, wherever it is, and so is all that is in it.
    if (depth > 0 && entries.some(({ name }) => name === ".git")) {
      return;
    }
    for (const entry of entries) {
      await breathe();
      if (signal?.aborted === true) {
        return;
      }
      const fullPath = path.join(verifiedDir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          await walk(fullPath, depth + 1);
        }
      } else if (entry.isFile() && staleTempFileName.test(entry.name)) {
        removeStale(fullPath);
      }
    }
  };
  await walk(rootDir, 0);
  return removed;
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

/** Reads a regular file under `containmentRoot` (`O_NOFOLLOW`), refusing one past `maxBytes`. */
export const readContainedBytesAsync = async (
  filePath: string,
  containmentRoot: string,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly error: "limit_exceeded" | "storage_error" }
> => {
  let fd: number;
  try {
    const opened = openFileNoFollow(filePath, { containmentRoot });
    fd = opened.fd;
    if (opened.stat.size > maxBytes) {
      closeSync(fd);
      return { ok: false, error: "limit_exceeded" };
    }
  } catch {
    return { ok: false, error: "storage_error" };
  }

  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
  } catch {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    return { ok: false, error: "storage_error" };
  }

  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.byteLength;
      if (total > maxBytes) {
        stream.destroy();
        return { ok: false, error: "limit_exceeded" };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, error: "storage_error" };
  }

  return { ok: true, bytes: Buffer.concat(chunks, total) };
};
