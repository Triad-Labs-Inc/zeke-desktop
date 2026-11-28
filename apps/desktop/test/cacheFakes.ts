import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cacheFileName, keptFileName } from "../src/main/cache/cacheFiles.ts";

/**
 * Temporary folders for tests that run the real local cache (`Cache.ts`)
 * on real SQLite files. Call {@link removeCacheFolders} after each test.
 */

const folders: Array<string> = [];

/** A new empty storage folder; the cache lives in `cache` inside it, as in the app. */
export const makeCacheFolder = () => {
  const storage = mkdtempSync(path.join(tmpdir(), "zeke-cache-test-"));
  folders.push(storage);
  return path.join(storage, "cache");
};

/** Deletes every folder {@link makeCacheFolder} made. */
export const removeCacheFolders = () => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
};

/** How many rows `table` holds in the account's cache file, read straight from the disk. */
export const countCachedRows = (folder: string, accountId: string, table: string) => {
  const database = new DatabaseSync(path.join(folder, cacheFileName(accountId)));
  try {
    return Number(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.["count"]);
  } finally {
    database.close();
  }
};

/**
 * The name of the account's kept file number `n` of the time `time` (the
 * test clock's milliseconds; it starts at 0), as the cache names it.
 */
export const keptFileOf = (accountId: string, time = 0, n = 0) =>
  keptFileName(cacheFileName(accountId), time, n);
