import { DatabaseSync } from "node:sqlite";

/**
 * Whether SQLite finds a search index whole, its full-text part too. Reads all
 * of it, so it runs in the index worker (`studioIndexWorker.ts`) and never in
 * the main process. `unknown` when the file could not be looked at just now.
 */
export const checkThreadSearchFile = (filePath: string): "ok" | "damaged" | "unknown" => {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.prepare("PRAGMA quick_check(1)").get()?.quick_check === "ok" ? "ok" : "damaged";
  } catch (error) {
    return isDamagedSqliteError(error) ? "damaged" : "unknown";
  } finally {
    if (db?.isOpen === true) db.close();
  }
};

/** `SQLITE_CORRUPT`, in any of its forms, or `SQLITE_NOTADB`. */
export const isDamagedSqliteError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  [11, 26].includes(error.errcode & 0xff);
