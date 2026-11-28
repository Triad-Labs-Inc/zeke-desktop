import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

/**
 * The small pieces every module that runs statements on a cache file
 * uses (`cacheDatabase.ts`, `cacheMessages.ts`, `cacheMigrations.ts`):
 * the error for a file that is not as this app wrote it, reading values
 * from rows without quoting them, and transactions. None of them ever
 * puts a value from the file in an error.
 */

/**
 * Why a file cannot be used as it is, from the cache's own checks. It
 * carries no value from the file.
 */
export class CacheFileUnusable extends Error {
  readonly reason: "newer-layout" | "unknown-layout" | "missing-step" | "unexpected-value";

  constructor(reason: CacheFileUnusable["reason"]) {
    super(`The cache file cannot be used (${reason}).`);
    this.name = "CacheFileUnusable";
    this.reason = reason;
  }
}

/** A row as `node:sqlite` returns it. */
export type Row = Record<string, SQLOutputValue>;

/**
 * `decode`, throwing {@link CacheFileUnusable} in place of the decoder's
 * error, which would quote the value from the file.
 */
export const unusableOnFailure =
  <A>(decode: (input: unknown) => A) =>
  (input: unknown): A => {
    try {
      return decode(input);
    } catch {
      throw new CacheFileUnusable("unexpected-value");
    }
  };

/**
 * A JSON column's value as it was written: `null` stays `null`, and text
 * that is not JSON makes the file unusable (the error would quote it). The
 * decoder of the row checks its shape.
 */
export const jsonColumn = (value: SQLOutputValue | undefined): unknown => {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new CacheFileUnusable("unexpected-value");
  }
  try {
    return JSON.parse(value);
  } catch {
    throw new CacheFileUnusable("unexpected-value");
  }
};

export const numberOf = (value: SQLOutputValue | undefined) => {
  if (typeof value !== "number") {
    throw new CacheFileUnusable("unexpected-value");
  }
  return value;
};

export const textOf = (value: SQLOutputValue | undefined) => {
  if (typeof value !== "string") {
    throw new CacheFileUnusable("unexpected-value");
  }
  return value;
};

/**
 * Runs `work` in one transaction: all of it is written, or none. Always
 * throws the error that stopped it.
 *
 * After some failures (a full disk, an input/output error, out of memory)
 * SQLite rolls the transaction back by itself. A `ROLLBACK` then fails
 * with "no transaction is active", SQLITE_ERROR, which would replace the
 * real error and make a full disk look like a damaged file, which is
 * deleted (see `classifyCacheFailure`). So it rolls back only a
 * transaction that is still open, and a failed rollback is not reported
 * in place of the error.
 *
 * A rollback that fails leaves the transaction open, and the next
 * `BEGIN IMMEDIATE` would fail with SQLITE_ERROR ("cannot start a
 * transaction within a transaction"), which reads as a damaged file and
 * gets it deleted. So the connection is closed then: closing ends the
 * transaction without writing it, and `Cache.ts` opens the file again at
 * the next call (see `CacheDatabase.isOpen`). Exported for its test.
 */
export const inTransaction = <A>(database: DatabaseSync, work: () => A): A => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        try {
          database.close();
        } catch {
          // Nothing more can be done here; `error` says what went wrong.
        }
      }
    }
    throw error;
  }
};
