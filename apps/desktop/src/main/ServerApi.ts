import {
  AccountId,
  CurrentUser,
  currentUserPath,
  desktopCodeExchangePath,
  InvalidWorkspaceRequest,
  NotSignedIn,
  signOutPath,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  WorkspaceNotFound,
  workspacePath,
  workspacesPath,
} from "@zeke/shared";
import { Context, Effect, Layer, Schema } from "effect";
import type { SignInCodeContents } from "./accounts/signInCode.ts";

/**
 * The server calls the main process makes for accounts and their
 * workspaces. Each carries at most one account's session token, as
 * `Authorization: Bearer`, and no cookies, so several accounts never share
 * anything.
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
const decodeWorkspaceList = Schema.decodeUnknownEffect(WorkspaceList);
const decodeWorkspace = Schema.decodeUnknownEffect(Workspace);

/** Every way a workspace call can fail. None of them holds a token or a body. */
export type WorkspaceCallFailure =
  | NotSignedIn
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | InvalidWorkspaceRequest
  | ServerUnreachable;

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

    /** The token's person's workspaces, from `GET /api/workspaces`. */
    listWorkspaces(token: string): Effect.Effect<WorkspaceList, WorkspaceCallFailure>;

    /** Creates a workspace owned by the token's person, at `POST /api/workspaces`. */
    createWorkspace(token: string, name: string): Effect.Effect<Workspace, WorkspaceCallFailure>;

    /** Renames a workspace, at `PATCH /api/workspaces/<id>`. Owners only. */
    renameWorkspace(
      token: string,
      workspaceId: string,
      name: string,
    ): Effect.Effect<Workspace, WorkspaceCallFailure>;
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
  readonly method: "GET" | "POST" | "PATCH";
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/**
 * A request with a JSON body. Better Auth's POST routes expect one, even an
 * empty one, and the workspace routes refuse any other content type.
 */
const jsonRequest = (
  method: "POST" | "PATCH",
  body: string,
  headers: Record<string, string> = {},
): RequestOptions => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body,
});

const jsonPost = (body: string, headers: Record<string, string> = {}) =>
  jsonRequest("POST", body, headers);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/**
 * The failure a workspace route's status stands for, after a 200 was ruled
 * out. Only 401 says the token is dead; every other failure says nothing
 * about it. The server's messages are not read: the window has its own
 * sentences, and a body is read only from a 200.
 */
const workspaceFailure = (status: number): WorkspaceCallFailure => {
  switch (status) {
    case 401:
      return new NotSignedIn({ message: "Sign in to continue." });
    case 403:
      return new WorkspaceActionNotAllowed({ message: "Not allowed." });
    case 404:
      return new WorkspaceNotFound({ message: "No such workspace." });
    case 400:
      return new InvalidWorkspaceRequest({ message: "Not a valid request." });
    case 503:
      return new ServerUnreachable({ reason: "unavailable" });
    default:
      return new ServerUnreachable({ reason: "unexpected-answer" });
  }
};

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

  /** Sends a workspace request and decodes a 200's body with `decode`. */
  const sendForWorkspaces = <A>(
    path: string,
    init: RequestOptions,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ) =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, init);
      if (status !== 200) {
        return yield* workspaceFailure(status);
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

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

    listWorkspaces: (token) =>
      sendForWorkspaces(
        workspacesPath,
        { method: "GET", headers: bearer(token) },
        decodeWorkspaceList,
      ),

    createWorkspace: (token, name) =>
      sendForWorkspaces(
        workspacesPath,
        jsonRequest("POST", JSON.stringify({ name }), bearer(token)),
        decodeWorkspace,
      ),

    renameWorkspace: (token, workspaceId, name) =>
      sendForWorkspaces(
        // The id is a UUID already; escaping keeps anything else inside one
        // path segment.
        workspacePath(encodeURIComponent(workspaceId)),
        jsonRequest("PATCH", JSON.stringify({ name }), bearer(token)),
        decodeWorkspace,
      ),
  });
};
