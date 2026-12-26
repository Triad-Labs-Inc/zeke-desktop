import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Where the local cache files live, and the file system work around them.
 * Synchronous, like the cache itself, and throws on failure: `Cache.ts`
 * decides what a failure means.
 *
 * The files sit in a `cache` folder inside the run's storage folder, which
 * `serverAddress.ts` keeps apart per server. They are not encrypted: they
 * hold what the server shows the person and the messages they wrote that
 * the server has not saved, never a token. The folder and the files are
 * readable by this user only. Every name starts with the hash of the
 * account's id (`<hash>`, see {@link cacheFileName}), and SQLite keeps its
 * side files (`-wal`, `-shm`, `-journal`) beside each, under the same name.
 *
 * The states a file can be in, written once, here. "Moved to deletion" is
 * {@link moveToDeletion}: renamed at once, deleted in the background.
 *
 * - `<hash>.sqlite`, the account's file.
 *   Created by the first write that may start it (`Cache.ts`), by the
 *   first read when the account has kept files and no file (Zeke stopped
 *   between keeping a file aside and building its replacement), or by
 *   {@link installQueueFile} (a queue-only file put in its place).
 *   Holds the server copies and the send queue; for an account that lost
 *   its token, only the queue.
 *   Moved to deletion when the person signs out or removes the account,
 *   and when the account loses its token: then replaced by a queue-only
 *   file, or just deleted when its queue is empty or cannot be read at all
 *   (`reduceToQueue` in `queueFiles.ts`). When this app cannot use it, it
 *   is renamed to a kept name instead ({@link keepUnusableCacheFile}).
 *   At start-up: kept for an account saved with a token; reduced to its
 *   queue for any other.
 * - `<hash>.queue-writing.sqlite`, a queue-only file being written.
 *   Created by `writeQueueFile` (`queueFiles.ts`), which renames it to
 *   `<hash>.queue.sqlite` once it is complete and closed. Found under this
 *   name, it is a write that stopped: it holds nothing that is not in the
 *   files it was made from, and is moved to deletion
 *   ({@link settleStagedQueue}), at start-up too.
 * - `<hash>.queue.sqlite`, a complete queue-only file.
 *   Holds the whole queue the account's file is being reduced to, until
 *   {@link installQueueFile} renames it to the account's name. A step that
 *   failed between is finished by {@link settleStagedQueue}, which every
 *   open of the account's file, every retry of a reduction and the
 *   start-up sweep run first: renamed to the account's name when that is
 *   free; when the account has a file again, renamed to a kept name, so
 *   its queue is merged in like any kept file's. Never deleted unread.
 * - `<hash>.kept-<time>-<n>.sqlite`, a kept file.
 *   Created by {@link keepUnusableCacheFile} (a file this app cannot use:
 *   damaged, not a database, a layout it cannot bring up to date, a newer
 *   layout) and by {@link settleStagedQueue} (above).
 *   May hold a queue. When its queue can be read, it is carried over into
 *   the account's file (or into the queue-only file the account is
 *   reduced to), and the kept file is moved to deletion once its messages
 *   are written there (a move that fails is tried again, the file held so
 *   it is never merged twice). When its queue cannot be read at all
 *   (damaged, not a database), it holds nothing of the person's the app
 *   can recover and does hold copies of server text: moved to deletion. A
 *   passing failure (busy, a full disk, an input/output error) keeps it,
 *   and it is tried again; after `maxKeptFileTries` in a row a reduction
 *   goes on without it, and a carry-over tries it only after a pause, so
 *   one stuck file blocks nothing. A newer layout's file is never read,
 *   changed or deleted here (see below).
 *   At start-up: carried over at the first open for an account with a
 *   token; reduced with the account's file for any other.
 * - `*.deleted`, a file moved to deletion.
 *   Deleted in the background right after the move
 *   ({@link deleteFilesMovedToDeletion}); what the app quit before
 *   deleting is deleted at the next start.
 * - `<hash>.previews`, a folder: the account's image previews
 *   (`previewFiles.ts`), server copies like the rest of its file.
 *   Created by the first preview kept (`Cache.savePreview`), only while
 *   the account's file holds the message's run and the account is not
 *   forgotten. Inside it, a run's folder is deleted once no channel names
 *   the run, and a message's folder once the message is read deleted.
 *   Moved to deletion with the account's files when the person signs out
 *   or removes the account ({@link moveAccountFilesToDeletion}), and
 *   alone when the account loses its token (its server copies go, its
 *   queue stays).
 *   At start-up: kept for an account saved with a token; moved to
 *   deletion for any other, also when no other file of it is left
 *   ({@link previewsFolderNamesIn}).
 * - `<hash>.drafts.json`, the account's drafts (`draftKeeper.ts`), with the
 *   send queue while `<hash>.sqlite` could not take it, and
 *   `<hash>.drafts.json.<id>.tmp`, one being written.
 *   Words only this computer may have, so start-up leaves the file of an
 *   account not saved: whether the person signed out or only lost the
 *   sign-in cannot be told by then. Both are moved to deletion when the
 *   person signs out or removes the account. A `.tmp` found at start-up is a
 *   write that stopped, and is deleted.
 * - A newer layout's file, under the account's name or a kept name.
 *   Written by a newer version of the app, before a downgrade. That app
 *   reads it back once it runs again, so this app never deletes or changes
 *   it in recovery or in a sweep: it only renames the account's file to a
 *   kept name (checking the layout before writing anything) and builds a
 *   new one. Only signing out or Remove deletes it.
 *
 * A folder that cannot be listed and searched: start-up and every call
 * leave every file as it is ({@link checkCacheFolder}).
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
 * {@link keepUnusableCacheFile}): beside the account's file, with
 * `.kept-<time>-<n>` before `.sqlite`, so SQLite names its side files
 * after it too. The time is the clock's, in milliseconds, 13 digits; `n`
 * is the first number no kept file of that time has, so two kept files
 * never share a name, and the time, then `n`, orders them oldest first.
 */
export const keptFileName = (fileName: string, now: number, n: number) =>
  `${hashOf(fileName)}.kept-${String(Math.trunc(now)).padStart(13, "0")}-${n}.sqlite`;

/** The time and `n` of an account's kept file's name, if it is one. */
const keptNameParts = (fileName: string, name: string) => {
  const match = new RegExp(`^${hashOf(fileName)}\\.kept-(\\d{13})-(\\d+)\\.sqlite$`).exec(name);
  return match === null ? undefined : { time: Number(match[1]), n: Number(match[2]) };
};

/** The account's folder of image previews (see the top of this file and `previewFiles.ts`). */
export const previewsFolderName = (fileName: string) => `${hashOf(fileName)}.previews`;

/** The file of the account's drafts (see the top of this file and `draftKeeper.ts`). */
export const draftFileName = (accountId: string) =>
  `${hashOf(cacheFileName(accountId))}.drafts.json`;

/** A drafts file, or one being written; the first group is the hash, the second the end of the latter's name. */
const draftFilePattern = /^([0-9a-f]{32})\.drafts\.json(\..+\.tmp)?$/;

/** An account's previews folder, as {@link previewsFolderName} names it. */
const previewsFolderPattern = /^([0-9a-f]{32})\.previews$/;

/** A complete queue-only file, waiting to take the place of the account's file (see the top of this file). */
export const queueFileName = (fileName: string) => `${hashOf(fileName)}.queue.sqlite`;

/** A queue-only file while it is written: not complete (see the top of this file). */
export const queueWritingFileName = (fileName: string) =>
  `${hashOf(fileName)}.queue-writing.sqlite`;

/**
 * A cache file, a kept one, a queue-only one, or one of their side files,
 * as this module names them; the first group is the account's
 * {@link cacheFileName}'s hash.
 */
const cacheFilePattern =
  /^([0-9a-f]{32})(?:\.kept-\d{13}-\d+|\.queue|\.queue-writing)?\.sqlite(?:-wal|-shm|-journal)?$/;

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
export const renameCacheFile = (folder: string, fileName: string, toName: string) => {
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
 * It keeps the file rather than deleting it: it may hold unsent messages,
 * which only this computer has (see `migrations` in `cacheDatabase.ts`).
 * It renames it to a new kept name, never over another file; what becomes
 * of a kept file is in the table at the top of this file.
 */
export const keepUnusableCacheFile = (folder: string, fileName: string, kept: string) => {
  renameCacheFile(folder, fileName, kept);
};

/**
 * The name the account's file gets when it is kept aside now (see
 * {@link keepUnusableCacheFile}): `now` is the clock's time, in
 * milliseconds. Asked before the move, so the caller can note the name
 * even when the move stops halfway.
 */
export const nextKeptName = (folder: string, fileName: string, now: number) => {
  let n = 0;
  while (existsSync(path.join(folder, keptFileName(fileName, now, n)))) {
    n += 1;
  }
  return keptFileName(fileName, now, n);
};

/**
 * Whether `error` says there is no folder at the path: nothing there, or a
 * file in its place (`existsSync` is true for a file). No folder holds no
 * cache file. Any other error (no permission) leaves the question open:
 * the folder may hold files this run cannot see, so callers throw.
 */
const isNoFolder = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

/**
 * Throws unless the folder can be used: there is no folder (see
 * {@link isNoFolder}; a file in its place too), or it is a folder this
 * user can both list and search. Every call runs it before anything
 * else touches the folder. In a folder it cannot search (mode 0600) or
 * list (mode 0000), `existsSync` says no for files that are there, so
 * without it a call would miss an older queue and start a new file, or
 * `prepareCacheFile` would set the mode back and send a newer message
 * first. So the cache is off while the folder stays so instead: the
 * caller skips the call, and the queue stays unread. Every call checks
 * again, so the cache comes back once the folder can be used; only
 * start-up's clean-up (`keepOnlyAccounts`) is not run again that run.
 */
export const checkCacheFolder = (folder: string) => {
  let isFolder: boolean;
  try {
    isFolder = statSync(folder).isDirectory();
  } catch (error) {
    if (isNoFolder(error)) {
      return;
    }
    throw error;
  }
  if (isFolder) {
    accessSync(folder, constants.R_OK | constants.X_OK);
  }
};

/** The names in the folder; none when there is no folder (see {@link isNoFolder}). */
const namesIn = (folder: string): ReadonlyArray<string> => {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (isNoFolder(error)) {
      return [];
    }
    throw error;
  }
};

/** The account's kept files (see {@link keepUnusableCacheFile}), oldest first. */
export const keptCacheFiles = (folder: string, fileName: string): ReadonlyArray<string> =>
  namesIn(folder)
    .flatMap((name) => {
      const parts = keptNameParts(fileName, name);
      return parts === undefined ? [] : [{ name, ...parts }];
    })
    .toSorted((left, right) => left.time - right.time || left.n - right.n)
    .map((kept) => kept.name);

/**
 * Puts the complete queue-only file ({@link queueFileName}) in the place of
 * the account's file, which is moved to deletion. Between the two steps
 * neither name holds the account's file; whatever runs next finishes the
 * move ({@link settleStagedQueue}).
 */
export const installQueueFile = (folder: string, fileName: string) => {
  moveToDeletion(folder, fileName);
  renameCacheFile(folder, queueFileName(fileName), fileName);
};

/**
 * Finishes what a reduction to the queue left halfway (see the top of this
 * file): a queue-only file still being written is moved to deletion; a
 * complete one takes the account's name when that is free, or else a kept
 * name, so its queue is merged into the account's file like any kept
 * file's. `now` is the clock's time, for the kept name. Run before the
 * account's file is opened, before a reduction, and at start-up.
 */
export const settleStagedQueue = (folder: string, fileName: string, now: number) => {
  moveToDeletion(folder, queueWritingFileName(fileName));
  const staged = queueFileName(fileName);
  if (!existsSync(path.join(folder, staged))) {
    return;
  }
  if (!existsSync(path.join(folder, fileName))) {
    renameCacheFile(folder, staged, fileName);
    return;
  }
  // The account has a file again (a sign-in started a new one while this
  // could not be installed): the staged queue is the older one.
  renameCacheFile(folder, staged, nextKeptName(folder, fileName, now));
};

/** The end of the name of a file moved to deletion. */
const asideSuffix = ".deleted";

/**
 * Moves a closed cache file and its side files to deletion: renamed now,
 * under names no account uses, for {@link deleteFilesMovedToDeletion} to
 * delete. Renaming is
 * instant, while deleting a large file can take tens of milliseconds; and
 * the account can start a new file at once, which the deletion cannot hit.
 */
export const moveToDeletion = (folder: string, fileName: string) => {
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
 * Moves every file of an account to deletion (its file, its queue-only
 * files, its kept files, newer layouts' included, its previews folder and
 * its drafts), with their side files:
 * the person signed out, or removed the account.
 */
export const moveAccountFilesToDeletion = (folder: string, fileName: string) => {
  moveToDeletion(folder, fileName);
  moveToDeletion(folder, previewsFolderName(fileName));
  moveToDeletion(folder, queueWritingFileName(fileName));
  moveToDeletion(folder, queueFileName(fileName));
  for (const kept of keptCacheFiles(folder, fileName)) {
    moveToDeletion(folder, kept);
  }
  for (const name of namesIn(folder)) {
    if (draftFilePattern.exec(name)?.[1] === hashOf(fileName)) {
      moveToDeletion(folder, name);
    }
  }
};

/**
 * The {@link cacheFileName} of every account with a file of any kind in the
 * folder. Throws when the folder is there but cannot be read.
 */
export const accountFileNamesIn = (folder: string): ReadonlySet<string> => {
  const fileNames = new Set<string>();
  for (const name of namesIn(folder)) {
    const hash = cacheFilePattern.exec(name)?.[1];
    if (hash !== undefined) {
      fileNames.add(`${hash}.sqlite`);
    }
  }
  return fileNames;
};

/**
 * The {@link cacheFileName} of every account with a previews folder in the
 * folder. Throws when the folder is there but cannot be read.
 */
export const previewsFolderNamesIn = (folder: string): ReadonlySet<string> => {
  const fileNames = new Set<string>();
  for (const name of namesIn(folder)) {
    const hash = previewsFolderPattern.exec(name)?.[1];
    if (hash !== undefined) {
      fileNames.add(`${hash}.sqlite`);
    }
  }
  return fileNames;
};

/**
 * Deletes the files moved to deletion, and drafts files whose writing
 * stopped, without holding up the main process. One that cannot be deleted
 * does not keep the others; the first failure is thrown at the end.
 */
export const deleteFilesMovedToDeletion = async (folder: string) => {
  let names: ReadonlyArray<string>;
  try {
    names = await readdir(folder);
  } catch (error) {
    if (isNoFolder(error)) {
      return;
    }
    throw error;
  }
  const failures: Array<unknown> = [];
  for (const name of names) {
    // A drafts file is written in one step of the main process, so none seen here is still wanted.
    if (name.endsWith(asideSuffix) || draftFilePattern.exec(name)?.[2] !== undefined) {
      // A previews folder moved to deletion is a folder.
      await rm(path.join(folder, name), { force: true, recursive: true }).catch((error: unknown) =>
        failures.push(error),
      );
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
};
