import { Database, recordHealthCheck } from "@zeke/db";
import type { DatabaseStatus } from "@zeke/shared";
import { Context, Duration, Effect } from "effect";

/**
 * A slow database is reported as unreachable rather than holding the health
 * request open. Connecting has its own, shorter limit in the driver.
 */
const checkTimeout = Duration.seconds(10);

/**
 * Tells `GET /health` whether the server can use its database. It names no
 * database vendor: `Server.ts` picks the implementation, and tests provide
 * their own.
 */
export class DatabaseHealth extends Context.Service<
  DatabaseHealth,
  {
    /**
     * Checks the database now. It never fails: a failure is reported as
     * `unreachable`, because the health report must still be sent.
     */
    readonly check: Effect.Effect<DatabaseStatus>;
  }
>()("@zeke/server/DatabaseHealth") {
  /** For a server without a database: a deployed stage before launch. */
  static readonly none = DatabaseHealth.of({ check: Effect.succeed("none") });

  /**
   * For a server with a database: each check records the server's health
   * check row. Any failure becomes `unreachable`; the error goes to the log,
   * never into the response.
   */
  static readonly fromDatabase = (database: Database["Service"]) =>
    DatabaseHealth.of({
      check: recordHealthCheck("server").pipe(
        Effect.provideService(Database, database),
        Effect.timeout(checkTimeout),
        Effect.as("ok" as const),
        Effect.catch((error) =>
          Effect.logWarning("The database health check failed", error).pipe(
            Effect.as("unreachable" as const),
          ),
        ),
      ),
    });
}
