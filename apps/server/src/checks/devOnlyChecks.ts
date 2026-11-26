import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { Effect, Option, type Redacted } from "effect";
import { type CheckAuth, makeCheckAuth } from "./auth/CheckAuth.ts";
import { CheckHyperdrive } from "./db/CheckDatabase.ts";

/**
 * THROWAWAY first-days checks, not product code.
 *
 * The checks that need a database. Deployed stages have no database yet, so
 * `Server.ts` builds these only under `alchemy dev`. Under `alchemy plan` or
 * `alchemy deploy` this never runs, so the Worker gets no Hyperdrive binding
 * and the Stack declares no Hyperdrive resource.
 */

/** The sign-in secrets as `Server.ts` reads them; each one may be missing. */
export interface SignInSecrets {
  readonly BETTER_AUTH_SECRET: Option.Option<Redacted.Redacted>;
  readonly GOOGLE_CLIENT_ID: Option.Option<Redacted.Redacted>;
  readonly GOOGLE_CLIENT_SECRET: Option.Option<Redacted.Redacted>;
}

export interface DevOnlyChecks {
  /** Drizzle over `@effect/sql-pg`, for `/check/db`. */
  readonly db: CheckDb;
  /** Better Auth, or `undefined` when a sign-in secret is missing. */
  readonly auth: CheckAuth | undefined;
}

const makeCheckDb = (hyperdrive: Cloudflare.Hyperdrive.ConnectClient) =>
  // Hyperdrive pools in transaction mode, so named prepared statements are
  // turned off as the `Drizzle.Postgres` docs advise. Each request opens its
  // own pool on its first query and closes it when the request ends.
  Drizzle.Postgres(hyperdrive.connectionString, { client: { prepare: false } });

export type CheckDb = Effect.Success<ReturnType<typeof makeCheckDb>>;

export const makeDevOnlyChecks = Effect.fn(function* (secrets: SignInSecrets) {
  const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(CheckHyperdrive);
  const db = yield* makeCheckDb(hyperdrive);

  const { BETTER_AUTH_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = secrets;
  const auth =
    Option.isSome(BETTER_AUTH_SECRET) &&
    Option.isSome(GOOGLE_CLIENT_ID) &&
    Option.isSome(GOOGLE_CLIENT_SECRET)
      ? yield* makeCheckAuth(hyperdrive, {
          betterAuthSecret: BETTER_AUTH_SECRET.value,
          googleClientId: GOOGLE_CLIENT_ID.value,
          googleClientSecret: GOOGLE_CLIENT_SECRET.value,
        })
      : undefined;

  return { db, auth } satisfies DevOnlyChecks;
});
