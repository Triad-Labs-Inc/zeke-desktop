import {
  localServerOrigin,
  productionServerOrigin,
  serverOriginProblem,
} from "@zeke/shared/serverOrigins";
import { Config, Effect, Schema } from "effect";
import type { ConnectedDatabaseKind } from "./serverDatabase.ts";

/**
 * The address people's browsers and the desktop app reach this server at:
 * its public origin. Better Auth takes it as its `baseURL`, so Google's
 * redirect address is `<public origin>/api/auth/callback/google`, and invite
 * links start with it.
 *
 * `alchemy dev` serves the Worker at `localServerOrigin` from
 * `@zeke/shared` (`http://localhost:1337`, on the port `Server.ts` pins),
 * the address registered with Google and the default public origin. To
 * reach it from another computer through a tunnel, start it with
 * `ZEKE_PUBLIC_URL` set to the tunnel's address (see
 * `docs/operations/two-computer-test.md`). Only the local Worker reads it.
 *
 * The `prod` Worker's public origin is `productionServerOrigin`, fixed in
 * code: it never reads `ZEKE_PUBLIC_URL`, so a value left in the Stack's
 * secrets or the shell cannot move production to another address or back
 * to `localhost`. A stage without a database has no public origin.
 */

/** The name of the setting that overrides `localServerOrigin`. */
export const publicUrlConfigName = "ZEKE_PUBLIC_URL";

/**
 * What is wrong with `value` as a public origin, as a sentence for the
 * person starting the server, or `undefined` when it is fine. The rule is
 * shared with the desktop app's `ZEKE_SERVER_URL`; see `serverOrigins.ts`
 * in `@zeke/shared`.
 */
export const publicOriginProblem = (value: string): string | undefined =>
  serverOriginProblem(publicUrlConfigName, value);

/** A string that {@link publicOriginProblem} finds nothing wrong with. */
export const PublicOrigin = Schema.String.check(
  Schema.makeFilter((value: string) => publicOriginProblem(value)),
);

/**
 * The local Worker's public origin: `ZEKE_PUBLIC_URL`, or `localServerOrigin` when it
 * is not set. A value that is set but not an origin fails the start with the
 * sentence from {@link publicOriginProblem}.
 *
 * Alchemy binds every Config the Worker's setup reads to the Worker (as a
 * secret, although this one is not secret), from the Stack's secret store
 * or the shell environment. When it is not set, nothing is bound and the
 * running Worker falls back to the same default.
 */
const readLocalPublicOrigin = Config.schema(PublicOrigin, publicUrlConfigName).pipe(
  Config.withDefault(localServerOrigin),
);

/** The public origin of a Worker with a database of `kind`. */
export const readPublicOrigin = (
  kind: ConnectedDatabaseKind,
): Effect.Effect<string, Config.ConfigError> =>
  kind === "production" ? Effect.succeed(productionServerOrigin) : readLocalPublicOrigin;
