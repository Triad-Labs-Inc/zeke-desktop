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

/**
 * Where a file that could not be used is kept (see
 * {@link discardUnusableCacheFile}): beside the account's file, with
 * `.kept` before `.sqlite`, so SQLite names its side files after it too.
 */
export const keptCacheFileName = (fileName: string) =>
  fileName.replace(/\.sqlite$/, ".kept.sqlite");

/**
 * A cache file, a kept one, or one of their side files, as
 * {@link cacheFileName} and {@link keptCacheFileName} name them; the first
 * group is the account's {@link cacheFileName}'s hash.
 */
const cacheFilePattern = /^([0-9a-f]{32})(?:\.kept)?\.sqlite(?:-wal|-shm|-journal)?$/;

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

/** Renames a closed cache file and its side files that exist to `toName`, replacing what is there. */
const renameCacheFile = (folder: string, fileName: string, toName: string) => {
  for (const suffix of sideFileSuffixes) {
    const from = path.join(folder, fileName + suffix);
    const to = path.join(folder, toName + suffix);
    if (existsSync(from)) {
      renameSync(from, to);
    } else {
      // A side file of an earlier kept file must not pass for this one's.
      rmSync(to, { force: true });
    }
  }
};

/**
 * Gets a closed file that cannot be used (damaged, not a database, or a
 * layout this app cannot bring up to date, newer ones included) out of
 * the way, so a new file can be built in its place. Every recovery path
 * in `Cache.ts` goes through here and nowhere else.
 *
 * It never deletes the file: it may hold unsent messages, which only this
 * computer has (see `migrations` in `cacheDatabase.ts`). It renames it to
 * {@link keptCacheFileName}, where `Cache.ts` reads its queue to carry it
 * over into the new file, and deletes it once that worked. One kept file
 * per account, the most recent: an older one still there is moved aside to
 * be deleted first. That loses its queue only when two files in a row
 * could not be used and the first could not be read either. A newer
 * layout (`kind`) is kept the same way, and this app never deletes or
 * changes it: the newer app, started again, reads its queue back (see
 * `Cache.ts`). Signing out deletes the kept file with the account's own.
 */
export const discardUnusableCacheFile = (
  folder: string,
  fileName: string,
  _kind: "unusable" | "newer",
) => {
  const kept = keptCacheFileName(fileName);
  if (existsSync(path.join(folder, kept))) {
    moveCacheFileAside(folder, kept);
  }
  renameCacheFile(folder, fileName, kept);
};

/** Whether the account has a kept file (see {@link discardUnusableCacheFile}). */
export const keptCacheFileExists = (folder: string, fileName: string) =>
  existsSync(path.join(folder, keptCacheFileName(fileName)));

/** Moves the account's kept file aside to be deleted, once its queue was carried over. */
export const deleteKeptCacheFile = (folder: string, fileName: string) => {
  moveCacheFileAside(folder, keptCacheFileName(fileName));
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

/** Moves an account's file and its kept file aside to be deleted, with their side files. */
export const moveAccountFilesAside = (folder: string, fileName: string) => {
  moveCacheFileAside(folder, fileName);
  moveCacheFileAside(folder, keptCacheFileName(fileName));
};

/**
 * Moves every account's files in the folder aside (its file and its kept
 * file, with their side files), except those of the files `keep` names.
 * Only for files no connection has open.
 */
export const moveCacheFilesAsideExcept = (folder: string, keep: ReadonlySet<string>) => {
  if (!existsSync(folder)) {
    return;
  }
  const fileNames = new Set<string>();
  for (const name of readdirSync(folder)) {
    const hash = cacheFilePattern.exec(name)?.[1];
    const fileName = hash === undefined ? undefined : `${hash}.sqlite`;
    if (fileName !== undefined && !keep.has(fileName)) {
      fileNames.add(fileName);
    }
  }
  for (const fileName of fileNames) {
    moveAccountFilesAside(folder, fileName);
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
