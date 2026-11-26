import { GetSessionResponse } from "@zeke/shared";
import { Effect, Schema } from "effect";

/**
 * FIRST-DAYS CHECK (check 10: two accounts at once).
 *
 * The two Better Auth routes the main process calls with one account's
 * session token. Every request carries that token as
 * `Authorization: Bearer`, which the server's `bearer()` plugin accepts, and
 * no cookies: there is no shared cookie jar, so several accounts can be
 * signed in at once without getting in each other's way.
 *
 * It uses the global `fetch`, so a plain Node script can run it too (see
 * `apps/desktop/checks/twoAccountsCheck.ts`).
 */

/** A request to the server failed. `step` says where. */
export class ServerAuthError extends Schema.TaggedError<ServerAuthError>()("ServerAuthError", {
  route: Schema.String,
  step: Schema.Literals(["request", "status", "body", "decode"]),
  cause: Schema.Defect(),
}) {}

const decodeGetSession = Schema.decodeUnknownEffect(GetSessionResponse);

export const makeServerAuth = (serverUrl: string) => {
  const call = Effect.fnUntraced(function* (route: string, token: string, method: "GET" | "POST") {
    const headers = { authorization: `Bearer ${token}` };
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(
          new URL(`/api/auth${route}`, serverUrl),
          method === "GET"
            ? { method, headers }
            : // Better Auth's POST routes expect a JSON body, even an empty one.
              { method, headers: { ...headers, "content-type": "application/json" }, body: "{}" },
        ),
      catch: (cause) => new ServerAuthError({ route, step: "request", cause }),
    });
    if (!response.ok) {
      return yield* new ServerAuthError({
        route,
        step: "status",
        cause: `HTTP ${response.status}`,
      });
    }
    const body: unknown = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new ServerAuthError({ route, step: "body", cause }),
    });
    return body;
  });

  /** The session this token belongs to, or `null` when it is no longer valid. */
  const getSession = Effect.fnUntraced(function* (token: string) {
    const body = yield* call("/get-session", token, "GET");
    return yield* decodeGetSession(body).pipe(
      Effect.mapError(
        (cause) => new ServerAuthError({ route: "/get-session", step: "decode", cause }),
      ),
    );
  });

  /** End this token's session on the server. Other sessions stay valid. */
  const signOut = (token: string) => call("/sign-out", token, "POST").pipe(Effect.asVoid);

  return { getSession, signOut };
};

export type ServerAuth = ReturnType<typeof makeServerAuth>;
