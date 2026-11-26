import {
  AccountId,
  CurrentUser,
  currentUserPath,
  desktopCodeExchangePath,
  NotSignedIn,
  signOutPath,
} from "@zeke/shared";
import { Context, Effect, Layer, Schema } from "effect";
import type { SignInCodeContents } from "./signInCode.ts";

/**
 * The three server calls the main process makes for accounts. Each carries
 * at most one account's session token, as `Authorization: Bearer`, and no
 * cookies, so several accounts never share anything.
 *
 * It takes `fetch` as a parameter: the app passes the global one, and tests
 * pass a fake server. Error values hold no token, code or response body, so
 * they are safe to log.
 */

/** The server did not give a usable answer. The account keeps its token. */
export class ServerUnreachable extends Schema.TaggedError<
  ServerUnreachable,
  { readonly brand: unique symbol }
>()("ServerUnreachable", {
  reason: Schema.Literals(["no-server", "network", "timeout", "unavailable", "unexpected-answer"]),
}) {}

/**
 * The server refused the sign-in code. `spent-or-expired` (404): the code
 * was used already or is older than five minutes. `mismatch` (400): its
 * state or the PKCE verifier did not match.
 */
export class SignInCodeRejected extends Schema.TaggedError<
  SignInCodeRejected,
  { readonly brand: unique symbol }
>()("SignInCodeRejected", { reason: Schema.Literals(["spent-or-expired", "mismatch"]) }) {}

/** A new session of the app's own, from exchanging a sign-in code. */
export interface NewSession {
  readonly token: string;
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
}

/**
 * Better Auth's answer from the code exchange. Better Auth writes it, not
 * our server code, so there is no shared Schema to import; unknown fields
 * are ignored.
 */
const NewSessionAnswer = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1)),
  // The id the accounts file keeps; one it would refuse later is refused now.
  user: Schema.Struct({ id: AccountId, name: Schema.String, email: Schema.String }),
});

const decodeNewSession = Schema.decodeUnknownEffect(NewSessionAnswer);
const decodeCurrentUser = Schema.decodeUnknownEffect(CurrentUser);

/** How long one request may take before the server counts as unreachable. */
const requestTimeout = "15 seconds";

export class ServerApi extends Context.Service<
  ServerApi,
  {
    /**
     * Exchanges a sign-in code and the PKCE verifier of the sign-in that
     * asked for it, at `POST /api/auth/electron/token`, for a new session.
     */
    exchangeCode(
      code: SignInCodeContents,
      codeVerifier: string,
    ): Effect.Effect<NewSession, SignInCodeRejected | ServerUnreachable>;

    /** Who the token belongs to, from `GET /api/me`. */
    currentUser(token: string): Effect.Effect<CurrentUser, NotSignedIn | ServerUnreachable>;

    /** Ends the token's session on the server. Other sessions stay valid. */
    signOut(token: string): Effect.Effect<void, ServerUnreachable>;
  }
>()("@zeke/desktop/ServerApi") {
  /**
   * Calls the server at `serverAddress`. `scheme` is the app's link scheme:
   * the app sends `<scheme>:/` as its `Origin`, as the Electron plugin's
   * own client does, and the server trusts exactly those origins.
   */
  static readonly layer = (options: ServerApiOptions) =>
    Layer.succeed(ServerApi, makeServerApi(options));
}

export interface ServerApiOptions {
  readonly serverAddress: string | undefined;
  readonly scheme: string;
  readonly fetch: typeof globalThis.fetch;
}

interface RequestOptions {
  readonly method: "GET" | "POST";
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** Better Auth's POST routes expect a JSON body, even an empty one. */
const jsonPost = (body: string, headers: Record<string, string> = {}): RequestOptions => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body,
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const makeServerApi = ({
  serverAddress,
  scheme,
  fetch,
}: ServerApiOptions): ServerApi["Service"] => {
  const origin = `${scheme}:/`;

  /**
   * Sends one request and, for a 200, reads its JSON body. Every other
   * answer is decided by its status alone, so a body that stalls cannot
   * delay acting on a 401. The request and the body read are one promise
   * under one abort signal, so the timeout cancels both.
   */
  const send = (path: string, init: RequestOptions) =>
    Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* new ServerUnreachable({ reason: "no-server" });
      }
      const url = new URL(path, serverAddress);
      return yield* Effect.tryPromise({
        try: async (signal): Promise<{ readonly status: number; readonly body: unknown }> => {
          const response = await fetch(url, {
            method: init.method,
            headers: { origin, accept: "application/json", ...init.headers },
            ...(init.body === undefined ? {} : { body: init.body }),
            credentials: "omit",
            // A redirect could carry the bearer token somewhere else.
            redirect: "error",
            signal,
          });
          if (response.status !== 200) {
            // Not read, so let it go.
            response.body?.cancel().catch(() => {});
            return { status: response.status, body: undefined };
          }
          // A body that is not JSON is treated like no body.
          const body: unknown = await response.json().catch(() => undefined);
          return { status: response.status, body };
        },
        catch: () => new ServerUnreachable({ reason: "network" }),
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(new ServerUnreachable({ reason: "timeout" })),
      }),
    );

  const unexpectedAnswer = new ServerUnreachable({ reason: "unexpected-answer" });

  return ServerApi.of({
    exchangeCode: (code, codeVerifier) =>
      Effect.gen(function* () {
        // The exact body the server's Electron plugin reads, and that its
        // own client sends: the identifier inside the code, the state, and
        // the verifier.
        const { status, body } = yield* send(
          desktopCodeExchangePath,
          jsonPost(
            JSON.stringify({
              token: code.identifier,
              state: code.state,
              code_verifier: codeVerifier,
            }),
          ),
        );
        if (status === 404) {
          return yield* new SignInCodeRejected({ reason: "spent-or-expired" });
        }
        if (status === 400) {
          return yield* new SignInCodeRejected({ reason: "mismatch" });
        }
        if (status === 503) {
          return yield* new ServerUnreachable({ reason: "unavailable" });
        }
        if (status !== 200) {
          return yield* unexpectedAnswer;
        }
        return yield* decodeNewSession(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    currentUser: (token) =>
      Effect.gen(function* () {
        const { status, body } = yield* send(currentUserPath, {
          method: "GET",
          headers: bearer(token),
        });
        // 401 is the only answer that says the token is dead. Every other
        // failure says nothing about it (see `Auth.currentUser` on the
        // server).
        if (status === 401) {
          return yield* new NotSignedIn({ message: "Sign in to continue." });
        }
        if (status === 503) {
          return yield* new ServerUnreachable({ reason: "unavailable" });
        }
        if (status !== 200) {
          return yield* unexpectedAnswer;
        }
        return yield* decodeCurrentUser(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }),

    signOut: (token) =>
      send(signOutPath, jsonPost("{}", bearer(token))).pipe(
        Effect.flatMap(({ status }) => {
          // 401: the session had already ended, which is what we wanted.
          // Known limit: Better Auth answers 200 even when deleting the
          // session failed in its database. The app forgets the token either
          // way, so this computer cannot use it again; the session then ends
          // when it expires.
          if (status === 200 || status === 401) {
            return Effect.void;
          }
          return Effect.fail(
            new ServerUnreachable({ reason: status === 503 ? "unavailable" : "unexpected-answer" }),
          );
        }),
      ),
  });
};
