import type { DatabaseStatus } from "@zeke/shared";
import { Context, Effect } from "effect";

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
}
