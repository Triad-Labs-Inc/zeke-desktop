import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Where the local cache files live, and the file system work around them.
 * Synchronous, like the cache itself, and throws on failure: `Cache.ts`
 * decides what a failure means.
 *
 * One file per account, in a `cache` folder inside the run's storage
 * folder, which `serverAddress.ts` keeps apart per server. The files are
 * not encrypted: they hold what the server shows the person, never a
 * token. The folder and the files are readable by this user only.
 */

/** The folder inside the storage folder that holds the cache files. */
export const cacheFolderName = "cache";

/**
 * The files SQLite may keep beside a database: the write-ahead log and its
 * index while it is open, and a rollback journal if the journal mode ever
 * changes. They hold the same messages, so they go with it.
 */
const sideFileSuffixes = ["", "-wal", "-shm", "-journal"] as const;

/**
 * An account's cache file name: the first 32 hex digits of the SHA-256 of
 * its id, so the name is safe on every file system whatever the id holds,
 * and the same on every run.
 */
export const cacheFileName = (accountId: string) =>
  `${createHash("sha256").update(accountId).digest("hex").slice(0, 32)}.sqlite`;

/** A cache file or one of its side files, as {@link cacheFileName} names them. */
const cacheFilePattern = /^([0-9a-f]{32}\.sqlite)(-wal|-shm|-journal)?$/;

/**
 * Makes the folder, readable by this user only, and the account's file if
 * it is missing, created with mode 0600 before SQLite opens it. SQLite
 * gives its side files the mode of the database file, so they are private
 * too. Both modes are set again, in case an older copy was looser.
 */
export const prepareCacheFile = (folder: string, fileName: string) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const filePath = path.join(folder, fileName);
  if (!existsSync(filePath)) {
    // `wx`: never through a file or link someone else put there.
    closeSync(openSync(filePath, "wx", 0o600));
  }
  for (const suffix of sideFileSuffixes) {
    if (existsSync(filePath + suffix)) {
      chmodSync(filePath + suffix, 0o600);
    }
  }
  return filePath;
};

/** Whether the account's file exists, without creating anything. */
export const cacheFileExists = (folder: string, fileName: string) =>
  existsSync(path.join(folder, fileName));

/** Deletes a cache file and its side files. Call it only once the file is closed. */
const deleteCacheFile = (folder: string, fileName: string) => {
  for (const suffix of sideFileSuffixes) {
    rmSync(path.join(folder, fileName + suffix), { force: true });
  }
};

/**
 * Gets a closed file that cannot be used (damaged, not a database, or a
 * layout this app cannot bring up to date, newer ones included) out of
 * the way, so a new file can be built in its place. Every recovery path
 * in `Cache.ts` goes through here and nowhere else.
 *
 * Today it deletes the file: it holds only copies of what the server
 * said, which the next loads bring back. Once a table holds something
 * only this computer has (the next layer's send queue), this must move
 * the file aside instead of deleting it, at least for a newer layout
 * (`kind`), and never lose that table (see `migrations` in
 * `cacheDatabase.ts`).
 */
export const discardUnusableCacheFile = (
  folder: string,
  fileName: string,
  _kind: "unusable" | "newer",
) => {
  deleteCacheFile(folder, fileName);
};

/** The end of the name of a file moved aside to be deleted. */
const asideSuffix = ".deleted";

/**
 * Moves a closed cache file and its side files aside, under names no
 * account uses, for {@link deleteFilesMovedAside} to delete. Renaming is
 * instant, while deleting a large file can take tens of milliseconds; and
 * the account can start a new file at once, which the deletion cannot hit.
 */
export const moveCacheFileAside = (folder: string, fileName: string) => {
  const aside = `${fileName}.${randomUUID()}`;
  for (const suffix of sideFileSuffixes) {
    if (existsSync(path.join(folder, fileName + suffix))) {
      renameSync(
        path.join(folder, fileName + suffix),
        path.join(folder, aside + suffix + asideSuffix),
      );
    }
  }
};

/**
 * Moves every cache file in the folder aside, with its side files, except
 * `keep`'s. Only for files no connection has open.
 */
export const moveCacheFilesAsideExcept = (folder: string, keep: ReadonlySet<string>) => {
  if (!existsSync(folder)) {
    return;
  }
  const fileNames = new Set<string>();
  for (const name of readdirSync(folder)) {
    const fileName = cacheFilePattern.exec(name)?.[1];
    if (fileName !== undefined && !keep.has(fileName)) {
      fileNames.add(fileName);
    }
  }
  for (const fileName of fileNames) {
    moveCacheFileAside(folder, fileName);
  }
};

/** Deletes the files moved aside, without holding up the main process. */
export const deleteFilesMovedAside = async (folder: string) => {
  if (!existsSync(folder)) {
    return;
  }
  for (const name of await readdir(folder)) {
    if (name.endsWith(asideSuffix)) {
      await rm(path.join(folder, name), { force: true });
    }
  }
};
