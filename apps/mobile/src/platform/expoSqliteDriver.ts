import * as SQLite from "expo-sqlite";
import type { SqliteDriver, SqlRow } from "../lib/cacheDb.ts";

/** The cache file in the app's own documents, never shared with another app. */
const cacheFileName = "zeke-cache.db";

export const openExpoSqliteDriver = async (): Promise<SqliteDriver> => {
  const database = await SQLite.openDatabaseAsync(cacheFileName);
  return {
    exec: (sql) => database.execAsync(sql),
    run: async (sql, params = []) => {
      const result = await database.runAsync(sql, [...params]);
      return { changes: result.changes, lastInsertRowId: result.lastInsertRowId };
    },
    all: (sql, params = []) => database.getAllAsync<SqlRow>(sql, [...params]),
    close: () => database.closeAsync(),
  };
};
