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
export const localBaseUrl = "http://localhost:1337";

/** The name of the setting that overrides {@link localBaseUrl}. */
export const publicUrlConfigName = "ZEKE_PUBLIC_URL";

/**
 * What is wrong with `value` as a public origin, as a sentence for the
 * person starting the server, or `undefined` when it is fine.
 *
 * Only an origin is accepted: `https://<host>[:port]`, or `http://` for
 * `localhost` and `127.0.0.1` only, with no path, query, fragment or
 * credentials. Better Auth sets `Secure` cookies exactly when the origin is
 * https, and a browser drops those over plain http, so plain http works only
 * on this machine.
 */
export const publicOriginProblem = (value: string): string | undefined => {
  const advice = `${publicUrlConfigName} must be an origin like https://example.trycloudflare.com or ${localBaseUrl}`;
  if (!URL.canParse(value)) {
    return `${advice}, not an address that cannot be read.`;
  }
  const url = new URL(value);
  const isLocalHost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost)) {
    return `${advice}: https, or http only for localhost.`;
  }
  if (url.username !== "" || url.password !== "") {
    return `${advice}, without a user name or password.`;
  }
  // `URL` turns `https://host` into `https://host/`, so the origin is the
  // value exactly when it has no path, query or fragment at all.
  if (url.origin !== value) {
    return `${advice}, without a path, query, fragment or trailing slash.`;
  }
  return undefined;
};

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
