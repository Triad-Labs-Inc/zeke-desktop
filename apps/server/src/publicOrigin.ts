import { localServerOrigin, serverOriginProblem } from "@zeke/shared";
import { Config, Schema } from "effect";

/**
 * The address people's browsers and the desktop app reach this server at:
 * its public origin. Better Auth takes it as its `baseURL`, so Google's
 * redirect address is `<public origin>/api/auth/callback/google`, and invite
 * links start with it.
 *
 * `alchemy dev` serves the Worker at {@link localBaseUrl}. To reach it from
 * another computer through a tunnel, start it with `ZEKE_PUBLIC_URL` set to
 * the tunnel's address (see `docs/operations/two-computer-test.md`). Only
 * the Worker with a database reads it, so a deployed stage needs nothing.
 */

/**
 * The local Worker's origin and the default public origin. `Server.ts` pins
 * `alchemy dev` to port 1337, and `http://localhost:1337` is the address
 * registered with Google.
 */
export const localBaseUrl = localServerOrigin;

/** The name of the setting that overrides {@link localBaseUrl}. */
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
 * The public origin from `ZEKE_PUBLIC_URL`, or {@link localBaseUrl} when it
 * is not set. A value that is set but not an origin fails the start with the
 * sentence from {@link publicOriginProblem}.
 *
 * Alchemy binds every Config the Worker's setup reads to the Worker (as a
 * secret, although this one is not secret), from the Stack's secret store
 * or the shell environment. When it is not set, nothing is bound and the
 * running Worker falls back to the same default.
 */
export const readPublicOrigin = Config.schema(PublicOrigin, publicUrlConfigName).pipe(
  Config.withDefault(localBaseUrl),
);
