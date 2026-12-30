import { checkDatabase, Database } from "@zeke/db";
import type { DatabaseStatus } from "@zeke/shared/Server";
import { Context, Duration, Effect } from "effect";

/**
 * A slow database is reported as unreachable rather than holding the health
 * request open. Connecting has its own, shorter limit in the driver.
 */
const checkTimeout = Duration.seconds(10);

/** Logs why the check failed, and reports the database as unreachable. */
const logFailure = (failure: string) =>
  Effect.logWarning(`The database health check failed: ${failure}`).pipe(
    Effect.as("unreachable" as const),
  );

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
  /** For a server without a database: a deployed stage other than `prod`. */
  static readonly none = DatabaseHealth.of({ check: Effect.succeed("none") });

  /**
   * For a server with a database: each check reads the database and writes
   * nothing. Any failure becomes `unreachable`. The log gets only a category
   * (connection failed, query failed or timed out), never the error itself,
   * which carries the SQL text and the driver's error.
   */
  static readonly fromDatabase = (database: Database["Service"]) =>
    DatabaseHealth.of({
      check: checkDatabase.pipe(
        Effect.provideService(Database, database),
        Effect.timeout(checkTimeout),
        Effect.as("ok" as const),
        Effect.catchTags({
          DatabaseError: (error) => logFailure(`${error.reason} failed`),
          TimeoutError: () => logFailure("timed out"),
        }),
      ),
    });
}
