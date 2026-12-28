import type { StudioScope } from "@zeke/shared";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
} from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  studioAccountDbPrefix,
  studioBackupsFolder,
  studioDbFileName,
} from "./studioStoreFiles.ts";

/**
 * Daily copies of the Studio databases. Studio's threads are saved nowhere but on this
 * computer, and an agent in Full access can delete or damage any file on it.
 */

export const keptStudioBackups = 7;

const partialSuffix = ".partial";

/** One backup per database at a time, so two calls never sweep each other's partial file. */
const inFlightBackups = new Set<string>();

const baseNameOf = (scope: StudioScope): string => studioDbFileName(scope).replace(/\.sqlite$/, "");

const backupNamePattern = (scope: StudioScope): RegExp =>
  new RegExp(`^${baseNameOf(scope)}\\.\\d{4}-\\d{2}-\\d{2}\\.sqlite$`);

/** Newest first. The date in the name sorts by itself. */
export const listStudioBackups = (
  storageRoot: string,
  scope: StudioScope,
): ReadonlyArray<string> => {
  const folder = studioBackupsFolder(storageRoot);
  const pattern = backupNamePattern(scope);
  try {
    return readdirSync(folder)
      .filter((name) => pattern.test(name))
      .toSorted()
      .toReversed()
      .map((name) => path.join(folder, name));
  } catch {
    return [];
  }
};

/** A link would lead to files that are not ours to remove or replace. */
const isRealFolder = (folder: string): boolean =>
  lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * Checks that `file` is a real migrated Studio database Zeke can open, and clears queued
 * limit-held runs so restoring a backup never replays background work that already finished.
 */
const prepareAndCheckCopy = (file: string, verify: (copy: DatabaseSync) => void): void => {
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error("The Studio backup copy is missing.");
  }
  // Not read-only: closing would leave SQLite's `-wal` and `-shm` files beside it,
  // and we clear `held_runs` so startup reconciliation marks any captured runs interrupted.
  const copy = new DatabaseSync(file);
  try {
    const version = copy.prepare("PRAGMA user_version").get()?.user_version;
    if (typeof version !== "number" || version <= 0) {
      throw new Error("The Studio backup copy has no migrated schema.");
    }
    verify(copy);
    copy.exec("DELETE FROM held_runs;");
  } finally {
    copy.close();
  }
};

/**
 * Copies `db` unless today's copy is there, then removes the oldest ones over
 * `keptStudioBackups`. Throws when no good copy could be made.
 */
export const backUpStudioDatabase = async (input: {
  readonly db: DatabaseSync;
  readonly storageRoot: string;
  readonly scope: StudioScope;
  readonly now: Date;
  /** Throws for a database Zeke would not open. */
  readonly verify: (copy: DatabaseSync) => void;
}): Promise<void> => {
  const { db, storageRoot, scope, now } = input;
  const folder = studioBackupsFolder(storageRoot);
  const base = baseNameOf(scope);
  const target = path.join(folder, `${base}.${now.toISOString().slice(0, 10)}.sqlite`);
  const flightKey = `${folder}\0${base}`;
  if (inFlightBackups.has(flightKey) || listStudioBackups(storageRoot, scope).includes(target)) {
    return;
  }
  inFlightBackups.add(flightKey);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!isRealFolder(folder)) {
      throw new Error("The Studio backups folder is not a folder.");
    }
    chmodSync(folder, 0o700);
    // Unfinished copies, an earlier day's too, with the files SQLite keeps beside one.
    const removePartials = () => {
      for (const name of readdirSync(folder)) {
        if (name.startsWith(`${base}.`) && name.includes(partialSuffix)) {
          rmSync(path.join(folder, name), { force: true });
        }
      }
    };
    removePartials();
    // The live database is on this disk too, and must not run out of room because of a copy.
    // Its own file can be smaller than the database, part of which may still be in the `-wal` file.
    const size = db
      .prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size")
      .get()?.bytes;
    const disk = statfsSync(folder);
    if (typeof size !== "number" || disk.bavail * disk.bsize < 2 * size) {
      throw new Error("There is too little room on the disk for a copy of the Studio database.");
    }
    const partial = `${target}.${randomUUID()}${partialSuffix}`;
    try {
      await backup(db, partial);
      // Closed meanwhile: the account may have been removed, and its copies with it.
      if (!db.isOpen) {
        return;
      }
      prepareAndCheckCopy(partial, input.verify);
      chmodSync(partial, 0o600);
      renameSync(partial, target);
    } finally {
      removePartials();
    }
    for (const old of listStudioBackups(storageRoot, scope).slice(keptStudioBackups)) {
      rmSync(old, { force: true });
    }
  } finally {
    inFlightBackups.delete(flightKey);
  }
};

const accountBackupNames = (storageRoot: string, accountId: string): ReadonlyArray<string> => {
  const prefix = studioAccountDbPrefix(accountId);
  const folder = studioBackupsFolder(storageRoot);
  try {
    if (lstatSync(folder).isSymbolicLink()) return [];
    return readdirSync(folder).filter((name) => name.startsWith(prefix));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
};

export const hasStudioAccountBackups = (storageRoot: string, accountId: string): boolean => {
  try {
    return accountBackupNames(storageRoot, accountId).length > 0;
  } catch {
    return false;
  }
};

export const deleteStudioAccountBackups = (storageRoot: string, accountId: string): void => {
  for (const name of accountBackupNames(storageRoot, accountId)) {
    rmSync(path.join(studioBackupsFolder(storageRoot), name), { force: true });
  }
};
