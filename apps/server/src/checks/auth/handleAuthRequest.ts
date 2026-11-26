import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { DevOnlyChecks } from "../devOnlyChecks.ts";
import { authBasePath } from "./CheckAuth.ts";

/**
 * THROWAWAY first-days check, not product code.
 *
 * Routes `/api/auth/*` to Better Auth when the Worker has it, and otherwise
 * says plainly why it does not.
 */
export const isAuthPath = (pathname: string) =>
  pathname === authBasePath || pathname.startsWith(`${authBasePath}/`);

const unavailable = (reason: string) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe({ ok: false, error: "AuthUnavailable", reason }, { status: 503 }),
  );

export const handleAuthRequest = (devOnly: DevOnlyChecks | undefined) => {
  if (devOnly === undefined) {
    return unavailable(
      "No database on this stage. Better Auth runs only under `alchemy dev` for now.",
    );
  }
  if (devOnly.auth === undefined) {
    return unavailable(
      "A sign-in secret is missing: BETTER_AUTH_SECRET, GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must all be bound.",
    );
  }
  return devOnly.auth.fetch;
};
