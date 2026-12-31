import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  agentAccessSeen,
  type AgentConnection,
  allowAgentMore,
  Database,
  findAgentConnectionToApp,
  findOAuthClient,
  listWorkspacesForAgent,
  saveAgentConnection,
  undoNewAgentConnection,
  type WorkspaceForAgent,
} from "@zeke/db";
import { Effect, Exit, Redacted, Schema, type Scope } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type { NotSignedIn, SignInUnavailable } from "@zeke/shared/Server";
import type { SignedInSession } from "../Auth.ts";
import { agentsSignInPath } from "./agentAddresses.ts";
import { agentScopes } from "./agentScopes.ts";
import { appIdentityOf } from "./appIdentity.ts";
import {
  allowMorePage,
  type ApprovalProblem,
  approvePage,
  type AskingApp,
  problemPage,
  signInToConnectPage,
} from "./approvalPages.ts";

/**
 * A person's answer to an app that wants to connect.
 *
 * Better Auth sends the browser here with the app's request in the query,
 * signed and good for ten minutes. The page sends that query back with the
 * person's choices, and nothing else from it is believed: the signature, the
 * session and each workspace are checked again. The request is also bound to
 * the session it was made for, so the answer always comes from the account
 * that saw the page.
 *
 * The page also sends back what it showed, and a choice counts only while
 * that is still so.
 *
 * Better Auth is told yes with the connection's id, which it puts on the
 * code and on every token after it (`reference_id`), so a new connection is
 * saved first and taken back if that fails. For one that exists the choices
 * are saved after, so a failure leaves it as it was; the code is given to
 * nobody unless they are. The database refuses a token whose connection is
 * gone.
 */

/** The session a request was signed for, in its query (Better Auth's name). */
const signedForSession = "ba_pl";

const requestMaxLength = 16 * 1024;

const Choice = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("connect"),
    request: Schema.String,
    seen: Schema.String,
    workspaces: Schema.Union([Schema.Literal("all"), Schema.Array(Schema.String)]),
    send: Schema.Boolean,
    edit: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("more"),
    request: Schema.String,
    seen: Schema.String,
    send: Schema.Boolean,
    edit: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("cancel"), request: Schema.String }),
]);
const decodeChoice = Schema.decodeUnknownExit(Choice);

export interface ApprovalsDeps {
  readonly database: Database["Service"];
  readonly secret: Redacted.Redacted;
  readonly currentSession: Effect.Effect<
    SignedInSession,
    NotSignedIn | SignInUnavailable,
    HttpServerRequest | Scope.Scope
  >;
  /** The address that starts the request again, from the start, for this query. */
  readonly startAgainAt: (request: URLSearchParams) => string | undefined;
  /** Gives Better Auth the person's answer; where the browser goes next, or `undefined`. */
  readonly answer: (input: {
    readonly request: string;
    /** The connection and what it may ask for, or none to say no. */
    readonly approved?: { readonly connectionId: string; readonly scopes: ReadonlyArray<string> };
  }) => Effect.Effect<string | undefined, never, HttpServerRequest>;
}

/** A page to show. */
export interface ApprovalPage {
  readonly status: number;
  readonly html: string;
}

/** What the page's script is told: where to go, or what to say. */
export type ApprovalAnswer =
  | { readonly status: 200; readonly body: { readonly url: string } }
  | { readonly status: number; readonly body: { readonly message: string } };

const problemStatus: Record<ApprovalProblem, number> = {
  expired: 400,
  broken: 400,
  signedOut: 401,
  tooMany: 429,
  unavailable: 503,
};

export const problemAnswer = (problem: ApprovalProblem, goOnAt?: string): ApprovalPage => ({
  status: problemStatus[problem],
  html: problemPage(problem, goOnAt),
});

const refusal = (status: number, message: string): ApprovalAnswer => ({
  status,
  body: { message },
});

const refusals = {
  notValid: refusal(400, "This page is out of date. Go back to the app and connect it again."),
  signedOut: refusal(401, "You signed out or changed accounts. Reload this page to continue."),
  workspaces: refusal(409, "One of these workspaces changed. Reload this page and pick again."),
  changed: refusal(
    409,
    "Something changed since this page opened. Reload this page and choose again.",
  ),
  ended: refusal(409, "This app is not connected any more. Go back to it and connect it again."),
  unavailable: refusal(503, "Something went wrong. Try again in a moment."),
};

const goTo = (url: string | undefined): ApprovalAnswer =>
  url === undefined ? refusals.unavailable : { status: 200, body: { url } };

/** Whether the app asks for more than its live connection may do, and for what. */
const askedMore = (
  scopes: ReadonlyArray<string>,
  connection: AgentConnection | undefined,
  workspaces: ReadonlyArray<WorkspaceForAgent>,
) => {
  const send = scopes.includes(agentScopes.send);
  const edit = scopes.includes(agentScopes.edit);
  if (
    connection === undefined ||
    !(send || edit) ||
    !workspaces.some((workspace) => workspace.allowed && !workspace.turnedOff)
  ) {
    return undefined;
  }
  const missing = { send: send && !connection.canSend, edit: edit && !connection.canEdit };
  // An app may ask for what it already has, when it lost its token: say it again.
  return missing.send || missing.edit ? missing : { send, edit };
};

const askingApp = (clientId: string, returnsTo: string) =>
  findOAuthClient(clientId).pipe(
    Effect.map((row): AskingApp | undefined => {
      if (row === undefined) {
        return undefined;
      }
      const identity = appIdentityOf(row);
      return {
        identity,
        returnsTo,
        ...(identity.verified.kind === "known" ? { knownHost: new URL(clientId).hostname } : {}),
      };
    }),
  );

export const makeApprovals = (deps: ApprovalsDeps) => {
  const secret = Redacted.value(deps.secret);

  /** The signed request in a query, or what is wrong with it. */
  const readRequest = (search: string) =>
    Effect.gen(function* () {
      const query = new URLSearchParams(search);
      // Better Auth adds these to the sign-in page's address when Google said no.
      const failed = query.has("error");
      query.delete("error");
      query.delete("error_description");
      const signed = query.toString();
      const genuine =
        search.length <= requestMaxLength &&
        (yield* Effect.promise(() => verifyOAuthQueryParams(signed, secret)));
      const clientId = query.get("client_id");
      const returnsTo = query.get("redirect_uri");
      if (genuine && clientId !== null && returnsTo !== null) {
        const scopes = (query.get("scope") ?? "").split(" ");
        return { signed, query, failed, clientId, returnsTo, scopes };
      }
      const expires = Number(query.get("exp") ?? Number.NaN) * 1000;
      return expires < Date.now() ? ("expired" as const) : ("broken" as const);
    });

  /** The session, when it is the one the request was signed for. */
  const sessionFor = (query: URLSearchParams) =>
    deps.currentSession.pipe(
      Effect.map((session) =>
        query.get(signedForSession) === session.sessionId ? session : undefined,
      ),
      Effect.catchTag("NotSignedIn", () => Effect.undefined),
    );

  const signInPage = (search: string) =>
    Effect.gen(function* () {
      const request = yield* readRequest(search);
      if (typeof request === "string") {
        return problemAnswer(request);
      }
      const app = yield* askingApp(request.clientId, request.returnsTo);
      const continueTo = deps.startAgainAt(request.query);
      if (app === undefined || continueTo === undefined) {
        return problemAnswer("broken");
      }
      return {
        status: 200,
        html: signInToConnectPage({
          app,
          continueTo,
          // Better Auth takes no bare `*` in an address to come back to.
          comeBackTo: `${agentsSignInPath}?${request.signed.replaceAll("*", "%2A")}`,
          failed: request.failed,
        }),
      };
    }).pipe(
      Effect.provideService(Database, deps.database),
      Effect.catch(() => Effect.succeed(problemAnswer("unavailable"))),
    );

  const approvalPage = (search: string) =>
    Effect.gen(function* () {
      const request = yield* readRequest(search);
      if (typeof request === "string") {
        return problemAnswer(request);
      }
      const { clientId, returnsTo, query, scopes } = request;
      const session = yield* sessionFor(query);
      if (session === undefined) {
        return problemAnswer("signedOut", deps.startAgainAt(query));
      }
      const { id: userId, email } = session.user;
      const [app, connection] = yield* Effect.all([
        askingApp(clientId, returnsTo),
        findAgentConnectionToApp({ userId, clientId }),
      ]);
      if (app === undefined) {
        return problemAnswer("broken");
      }
      const workspaces = yield* listWorkspacesForAgent({ userId, connection });
      const more = askedMore(scopes, connection, workspaces);
      const seen = agentAccessSeen(connection, workspaces);
      return {
        status: 200,
        html:
          more !== undefined && connection !== undefined
            ? allowMorePage({
                app,
                email,
                workspaces,
                all: connection.allWorkspaces,
                seen,
                ...more,
              })
            : approvePage({
                app,
                email,
                workspaces,
                seen,
                ...(connection === undefined ? {} : { connected: connection }),
              }),
      };
    }).pipe(
      Effect.provideService(Database, deps.database),
      Effect.catch(() => Effect.succeed(problemAnswer("unavailable"))),
    );

  /** Tells Better Auth yes for a connection, with the scopes it may have now. */
  const approve = (
    request: string,
    scopes: ReadonlyArray<string>,
    connection: Pick<AgentConnection, "id" | "canSend" | "canEdit">,
  ) =>
    deps.answer({
      request,
      approved: {
        connectionId: connection.id,
        scopes: scopes.filter(
          (scope) =>
            (scope !== agentScopes.send || connection.canSend) &&
            (scope !== agentScopes.edit || connection.canEdit),
        ),
      },
    });

  /**
   * The answer to an app that asked for more, whatever the person chose. The
   * token gets every scope it asked for: they allow nothing, and one without
   * them would have the app ask again on its next try (`mcpRoute.ts`). A no
   * would make Claude Code forget its sign-in, reading included.
   */
  const wasAsked = (request: string, scopes: ReadonlyArray<string>, connection: AgentConnection) =>
    deps.answer({ request, approved: { connectionId: connection.id, scopes } });

  const decide = (body: unknown) =>
    Effect.gen(function* () {
      const decoded = decodeChoice(body);
      if (Exit.isFailure(decoded)) {
        return refusals.notValid;
      }
      const choice = decoded.value;
      const request = yield* readRequest(choice.request);
      if (typeof request === "string") {
        return refusals.notValid;
      }
      const { signed, clientId, scopes } = request;
      const session = yield* sessionFor(request.query);
      if (session === undefined) {
        return refusals.signedOut;
      }
      const userId = session.user.id;

      const before = yield* findAgentConnectionToApp({ userId, clientId });
      const present = yield* listWorkspacesForAgent({ userId, connection: before });
      if (choice.kind === "cancel") {
        return goTo(
          before !== undefined && askedMore(scopes, before, present) !== undefined
            ? yield* wasAsked(signed, scopes, before)
            : yield* deps.answer({ request: signed }),
        );
      }
      if (choice.seen !== agentAccessSeen(before, present)) {
        return refusals.changed;
      }
      if (choice.kind === "more") {
        if (before === undefined) {
          return refusals.ended;
        }
        // Only turned on here, and only what the app asked for.
        const more = {
          ...(choice.send && scopes.includes(agentScopes.send) ? { canSend: true as const } : {}),
          ...(choice.edit && scopes.includes(agentScopes.edit) ? { canEdit: true as const } : {}),
        };
        const url = yield* wasAsked(signed, scopes, before);
        if (url !== undefined) {
          yield* allowAgentMore(before, { more, seen: choice.seen });
        }
        return goTo(url);
      }
      const access = { canSend: choice.send, canEdit: choice.edit };
      const save = saveAgentConnection({
        userId,
        clientId,
        choice: { workspaces: choice.workspaces, ...access },
        seen: choice.seen,
      });
      if (before !== undefined) {
        const url = yield* approve(signed, scopes, { id: before.id, ...access });
        if (url !== undefined) {
          yield* save;
        }
        return goTo(url);
      }
      const connection = yield* save;
      const url = yield* approve(signed, scopes, connection);
      if (url === undefined) {
        // The app never heard of it, so it is not connected.
        yield* undoNewAgentConnection(connection);
      }
      return goTo(url);
    }).pipe(
      Effect.provideService(Database, deps.database),
      Effect.catchTags({
        AgentAccessChanged: () => Effect.succeed(refusals.changed),
        AgentWorkspaceNotAllowed: () => Effect.succeed(refusals.workspaces),
      }),
      Effect.catch(() => Effect.succeed(refusals.unavailable)),
    );

  return { signInPage, approvalPage, decide };
};
