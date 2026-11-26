import { BetterAuth } from "@alchemy.run/better-auth";
import { Drizzle } from "@alchemy.run/better-auth/Drizzle";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { electron } from "@better-auth/electron";
import { desktopTrustedOrigins } from "@zeke/shared";
import { bearer } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/node-postgres";
import { Effect, Redacted } from "effect";
import { Pool } from "pg";
import * as authSchema from "../db/authSchema.ts";

/**
 * THROWAWAY first-days check, not product code. The product's own auth
 * module is written later; delete this file with the rest of `checks/`.
 *
 * The one module that wraps Better Auth. It answers one question: does
 * Better Auth run on the Worker under `alchemy dev`, storing its rows in the
 * local Postgres through Hyperdrive and Drizzle, with Google sign-in?
 *
 * It uses `@alchemy.run/better-auth`, the documented way to run Better Auth
 * in an Alchemy Worker. That package builds one `betterAuth()` instance per
 * request (a `pg` pool cannot outlive a request on Workers), turns
 * `auth.api.*` failures into the tagged `BetterAuthApiError`, and hands
 * Better Auth's background work to `waitUntil`.
 *
 * The Worker creates it only under `alchemy dev` (see `devOnlyChecks.ts`):
 * deployed stages have no database yet.
 */

/** Better Auth serves its routes under this path, on the Worker's origin. */
export const authBasePath = "/api/auth";

/**
 * The local Worker's origin. `Server.ts` pins `alchemy dev` to port 1337, so
 * the Google redirect address is `http://localhost:1337/api/auth/callback/google`.
 */
const localBaseUrl = "http://localhost:1337";

export interface CheckAuthSecrets {
  readonly betterAuthSecret: Redacted.Redacted;
  readonly googleClientId: Redacted.Redacted;
  readonly googleClientSecret: Redacted.Redacted;
}

/**
 * Better Auth's database: a raw Drizzle instance over `pg`, the shape the
 * Drizzle adapter needs (Alchemy's own `Drizzle.Postgres` returns Effects,
 * which the Promise-based adapter cannot use). The inner Effect runs once
 * per request: it opens a one-connection pool and ends it when the request
 * finishes.
 */
const authDatabase = (hyperdrive: Cloudflare.Hyperdrive.ConnectClient) =>
  Drizzle(
    Effect.gen(function* () {
      const connectionString = yield* hyperdrive.connectionString;
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => new Pool({ connectionString: Redacted.value(connectionString), max: 1 })),
        (openPool) => Effect.promise(() => openPool.end()),
      );
      return drizzle({ client: pool, relations: authSchema.authRelations });
    }),
    { provider: "pg", schema: authSchema },
  );

export const makeCheckAuth = (
  hyperdrive: Cloudflare.Hyperdrive.ConnectClient,
  secrets: CheckAuthSecrets,
) =>
  BetterAuth({
    basePath: authBasePath,
    baseURL: localBaseUrl,
    // Passing our own secret also stops Alchemy from creating a random one
    // as a Stack resource.
    secret: secrets.betterAuthSecret,
    // The schema is ours: `authSchema.ts` and the drizzle-kit migrations.
    migrate: false,
    socialProviders: {
      google: {
        clientId: Redacted.value(secrets.googleClientId),
        clientSecret: Redacted.value(secrets.googleClientSecret),
        // Google shows its account picker every time, so "Add account" in
        // the desktop app can choose a second Google account.
        prompt: "select_account",
      },
    },
    // TEMPORARY first-days stand-in, to be deleted: email and password let
    // a headless machine prove that users, accounts and sessions are written
    // and read back. The product signs in with Google only (AGENTS.md), and
    // this module exists only under `alchemy dev`, so deployed stages can
    // never offer it.
    emailAndPassword: { enabled: true },
    // The desktop app sends each account's session token as a bearer token.
    // `electron()` adds the desktop sign-in routes under
    // `/api/auth/electron/*` and hands the browser's sign-in to the app (see
    // `desktopSignInPage.ts`). It stores its one-time codes in the
    // `verification` table, so it needs no tables of its own.
    plugins: [bearer(), electron()],
    // The Electron client sends `<scheme>:/` as its Origin.
    trustedOrigins: desktopTrustedOrigins,
    advanced: {
      // Cloudflare sets this header on every request and replaces any value
      // the client sent.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
  }).pipe(Effect.provide(authDatabase(hyperdrive)));

/** The Better Auth instance the Worker holds under `alchemy dev`. */
export type CheckAuth = Effect.Success<ReturnType<typeof makeCheckAuth>>;
