import { DatabaseSync } from "node:sqlite";
import type { DocSql, DocSqlValue } from "../src/docs/docRoomStorage.ts";

/** A doc room's storage seam for tests (`docRoomCore.test.ts`, `docProjection.test.ts`). */

/** `DocSql` over `node:sqlite`, recording which statements ran inside a transaction. */
export const makeSql = () => {
  const db = new DatabaseSync(":memory:");
  let depth = 0;
  const statements: Array<{ readonly query: string; readonly inTransaction: boolean }> = [];
  const sql: DocSql = {
    exec: (query, ...bindings) => {
      statements.push({ query, inTransaction: depth > 0 });
      return db
        .prepare(query)
        .all(...bindings)
        .map((row) => {
          const values: Record<string, DocSqlValue> = {};
          for (const [key, value] of Object.entries(row)) {
            values[key] = typeof value === "bigint" ? Number(value) : value;
          }
          return values;
        });
    },
    transaction: (run) => {
      if (depth > 0) {
        throw new Error("Nested transactions are not used.");
      }
      db.exec("begin");
      depth += 1;
      try {
        const result = run();
        db.exec("commit");
        return result;
      } catch (error) {
        db.exec("rollback");
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
  return { sql, statements };
};
