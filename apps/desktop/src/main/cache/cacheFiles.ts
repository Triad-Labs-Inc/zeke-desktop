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

/** The account's file's name without `.sqlite`: the hash of its id. */
const hashOf = (fileName: string) => fileName.replace(/\.sqlite$/, "");

/**
 * The name a file that could not be used gets (see
 * {@link discardUnusableCacheFile}): beside the account's file, with
 * `.kept-<time>-<n>` before `.sqlite`, so SQLite names its side files
 * after it too. The time is the clock's, in milliseconds, 13 digits; `n`
 * is the first number no kept file of that time has, so two kept files
 * never share a name, and the time, then `n`, orders them oldest first.
 */
const keptName = (fileName: string, now: number, n: number) =>
  `${hashOf(fileName)}.kept-${String(Math.trunc(now)).padStart(13, "0")}-${n}.sqlite`;

/** The time and `n` of an account's kept file's name, if it is one. */
const keptNameParts = (fileName: string, name: string) => {
  const match = new RegExp(`^${hashOf(fileName)}\\.kept-(\\d{13})-(\\d+)\\.sqlite$`).exec(name);
  return match === null ? undefined : { time: Number(match[1]), n: Number(match[2]) };
};

/**
 * Where a queue-only file is written before it takes the place of the
 * account's file (see `Cache.ts`, `reduceToQueue`).
 */
export const queueFileName = (fileName: string) => `${hashOf(fileName)}.queue.sqlite`;

/**
 * A cache file, a kept one, a queue file, or one of their side files, as
 * this module names them; the first group is the account's
 * {@link cacheFileName}'s hash.
 */
const cacheFilePattern =
  /^([0-9a-f]{32})(?:\.kept-\d{13}-\d+|\.queue)?\.sqlite(?:-wal|-shm|-journal)?$/;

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
      // A side file of an earlier file must not pass for this one's.
      rmSync(to, { force: true });
    }
  }
};

/**
 * Gets a closed file that cannot be used (damaged, not a database, or a
 * layout this app cannot bring up to date, newer ones included) out of
 * the way, so a new file can be built in its place. Every recovery path
 * in `Cache.ts` goes through here and nowhere else. `kept` is the name it
 * gets ({@link nextKeptName}).
 *
 * It never deletes the file: it may hold unsent messages, which only this
 * computer has (see `migrations` in `cacheDatabase.ts`). It renames it to
 * a new kept name, never over another file, so every kept file stays
 * until `Cache.ts` has carried its queue over into the account's file and
 * deletes it. A newer layout's file is kept the same way, and this app
 * never deletes or changes it: the newer app, started again, reads its
 * queue back (see `Cache.ts`). Signing out or Remove deletes every kept
 * file with the account's own.
 */
export const discardUnusableCacheFile = (folder: string, fileName: string, kept: string) => {
  renameCacheFile(folder, fileName, kept);
};

/**
 * The name the account's file gets when it is kept aside now (see
 * {@link discardUnusableCacheFile}): `now` is the clock's time, in
 * milliseconds. Asked before the move, so the caller can note the name
 * even when the move stops halfway.
 */
export const nextKeptName = (folder: string, fileName: string, now: number) => {
  let n = 0;
  while (existsSync(path.join(folder, keptName(fileName, now, n)))) {
    n += 1;
  }
  return keptName(fileName, now, n);
};

/** The account's kept files (see {@link discardUnusableCacheFile}), oldest first. */
export const keptCacheFiles = (folder: string, fileName: string): ReadonlyArray<string> => {
  if (!existsSync(folder)) {
    return [];
  }
  return readdirSync(folder)
    .flatMap((name) => {
      const parts = keptNameParts(fileName, name);
      return parts === undefined ? [] : [{ name, ...parts }];
    })
    .toSorted((left, right) => left.time - right.time || left.n - right.n)
    .map((kept) => kept.name);
};

/**
 * Puts the queue-only file (see {@link queueFileName}), written and
 * closed, in the place of the account's file, which is moved aside to be
 * deleted. Between the two steps neither name holds the account's file;
 * a start that finds the queue file alone finishes the move
 * ({@link settleQueueFile}).
 */
export const replaceWithQueueFile = (folder: string, fileName: string) => {
  moveCacheFileAside(folder, fileName);
  renameCacheFile(folder, queueFileName(fileName), fileName);
};

/**
 * After a run that stopped while writing a queue-only file: the queue file
 * alone was complete (it is closed before the account's file is moved),
 * so it becomes the account's file; beside the account's file, it was not
 * finished, and goes.
 */
export const settleQueueFile = (folder: string, fileName: string) => {
  const queueFile = queueFileName(fileName);
  if (!existsSync(path.join(folder, queueFile))) {
    return;
  }
  if (existsSync(path.join(folder, fileName))) {
    moveCacheFileAside(folder, queueFile);
  } else {
    renameCacheFile(folder, queueFile, fileName);
  }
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
 * Moves an account's file, its queue file and its kept files aside to be
 * deleted, with their side files: the person signed out, or removed the
 * account.
 */
export const moveAccountFilesAside = (folder: string, fileName: string) => {
  moveCacheFileAside(folder, fileName);
  moveCacheFileAside(folder, queueFileName(fileName));
  for (const kept of keptCacheFiles(folder, fileName)) {
    moveCacheFileAside(folder, kept);
  }
};

/** The {@link cacheFileName} of every account with a file of any kind in the folder. */
export const accountFileNamesIn = (folder: string): ReadonlySet<string> => {
  const fileNames = new Set<string>();
  if (!existsSync(folder)) {
    return fileNames;
  }
  for (const name of readdirSync(folder)) {
    const hash = cacheFilePattern.exec(name)?.[1];
    if (hash !== undefined) {
      fileNames.add(`${hash}.sqlite`);
    }
  }
  return fileNames;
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
