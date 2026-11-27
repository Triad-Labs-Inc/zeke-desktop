import {
  AcceptedInvite,
  acceptInvitePath,
  AccountId,
  ChangeMemberRequest,
  CreatedInvite,
  CreateInviteRequest,
  CurrentUser,
  currentUserPath,
  desktopCodeExchangePath,
  type GrantableRole,
  InvalidWorkspaceRequest,
  InviteCodeRequest,
  InviteList,
  InviteNotFound,
  InvitePreview,
  invitePreviewPath,
  leaveWorkspacePath,
  Member,
  MemberList,
  MemberNotFound,
  NotSignedIn,
  signOutPath,
  Workspace,
  WorkspaceActionNotAllowed,
  workspaceInvitePath,
  workspaceInvitesPath,
  WorkspaceList,
  workspaceMemberPath,
  workspaceMembersPath,
  WorkspaceNotFound,
  workspacePath,
  workspacesPath,
} from "@zeke/shared";
import { Context, type DateTime, Effect, Layer, Option, Schema } from "effect";
import type { SignInCodeContents } from "./accounts/signInCode.ts";

/**
 * The server calls the main process makes for accounts, their workspaces,
 * the members and invite links of a workspace, and joining with an invite.
 * Each carries at most one account's session token, as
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
const decodeMember = Schema.decodeUnknownEffect(Member);
const decodeMemberList = Schema.decodeUnknownEffect(MemberList);
const decodeInviteList = Schema.decodeUnknownEffect(InviteList);
const decodeCreatedInvite = Schema.decodeUnknownEffect(CreatedInvite);
const decodeInvitePreview = Schema.decodeUnknownEffect(InvitePreview);
const decodeAcceptedInvite = Schema.decodeUnknownEffect(AcceptedInvite);
const encodeChangeMember = Schema.encodeEffect(ChangeMemberRequest);
const encodeCreateInvite = Schema.encodeEffect(CreateInviteRequest);
const encodeInviteCode = Schema.encodeEffect(InviteCodeRequest);

/**
 * The server answers 404 for a workspace, a member and an invite link that
 * is not there (for this person), with the failure's tag in the body. Only
 * the tag is read.
 */
const NotFoundBody = Schema.Struct({
  _tag: Schema.Literals(["WorkspaceNotFound", "MemberNotFound", "InviteNotFound"]),
});

type NotFoundTag = (typeof NotFoundBody.Type)["_tag"];

/** The tag of a 404's body, if it is one of the three. */
const notFoundTagOf = (body: unknown) =>
  Option.map(Schema.decodeUnknownOption(NotFoundBody)(body), ({ _tag: tag }) => tag);

/** Every way a workspace call can fail. None of them holds a token or a body. */
export type WorkspaceCallFailure =
  | NotSignedIn
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | InvalidWorkspaceRequest
  | ServerUnreachable;

/**
 * The app could not turn a request into its JSON body, so nothing was
 * sent. The request Schemas take only values the app made itself, so this
 * is a bug in the app, never something the person did.
 */
export class RequestNotEncoded extends Schema.TaggedError<
  RequestNotEncoded,
  { readonly brand: unique symbol }
>()("RequestNotEncoded", {}) {}

/**
 * Every way a call on a workspace's members or invite links can fail: a
 * workspace call's failures, the person or link not being there, and a
 * request the app could not encode.
 */
export type MembersCallFailure =
  WorkspaceCallFailure | MemberNotFound | InviteNotFound | RequestNotEncoded;

/** Every way previewing an invite code can fail. It needs no sign-in. */
export type InvitePreviewFailure = InviteNotFound | ServerUnreachable;

/** Every way accepting an invite can fail. */
export type AcceptInviteFailure = NotSignedIn | InviteNotFound | ServerUnreachable;

/** A new invite link: its role, and for a guest link, when the guest's access ends. */
export interface NewInvite {
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: DateTime.Utc | null;
}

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

    /** Everyone in the workspace, from `GET /api/workspaces/<id>/members`. */
    listMembers(token: string, workspaceId: string): Effect.Effect<MemberList, MembersCallFailure>;

    /** Changes a person's role, at `PATCH …/members/<userId>` with `{ "role": … }`. */
    changeMemberRole(
      token: string,
      workspaceId: string,
      userId: string,
      role: GrantableRole,
    ): Effect.Effect<Member, MembersCallFailure>;

    /**
     * Sets, or with `null` clears, when a guest's access ends, at
     * `PATCH …/members/<userId>` with `{ "accessEndsAt": … }`.
     */
    setGuestAccessEnd(
      token: string,
      workspaceId: string,
      userId: string,
      accessEndsAt: DateTime.Utc | null,
    ): Effect.Effect<Member, MembersCallFailure>;

    /** Removes a person, at `DELETE …/members/<userId>`; answers the list without them. */
    removeMember(
      token: string,
      workspaceId: string,
      userId: string,
    ): Effect.Effect<MemberList, MembersCallFailure>;

    /**
     * The token's person leaves the workspace, at `POST …/leave`; answers
     * their workspaces without it.
     */
    leaveWorkspace(
      token: string,
      workspaceId: string,
    ): Effect.Effect<WorkspaceList, MembersCallFailure>;

    /** The live invite links, from `GET /api/workspaces/<id>/invites`. */
    listInvites(token: string, workspaceId: string): Effect.Effect<InviteList, MembersCallFailure>;

    /** Creates an invite link, at `POST …/invites`; the answer holds the whole link. */
    createInvite(
      token: string,
      workspaceId: string,
      invite: NewInvite,
    ): Effect.Effect<CreatedInvite, MembersCallFailure>;

    /** Revokes an invite link, at `DELETE …/invites/<id>`; answers the live links left. */
    revokeInvite(
      token: string,
      workspaceId: string,
      inviteId: string,
    ): Effect.Effect<InviteList, MembersCallFailure>;

    /** What an invite code is for, from `POST /api/invites/preview`. No token. */
    previewInvite(code: string): Effect.Effect<InvitePreview, InvitePreviewFailure>;

    /** The token's person joins with an invite code, at `POST /api/invites/accept`. */
    acceptInvite(token: string, code: string): Effect.Effect<AcceptedInvite, AcceptInviteFailure>;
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
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly headers: Record<string, string>;
  readonly body?: string;
  /**
   * Whether a 404's body is read too, to tell which thing was not found.
   * Only the member and invite routes need it.
   */
  readonly readNotFoundBody?: boolean;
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

/**
 * A request without a body that still says `content-type: application/json`.
 * The server requires it on every route that changes something, the
 * body-less `DELETE` and leave routes included: it is its CSRF rule.
 */
const bodylessJsonRequest = (
  method: "POST" | "DELETE",
  headers: Record<string, string>,
): RequestOptions => ({
  method,
  headers: { "content-type": "application/json", ...headers },
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The failure for a 404 whose body names what was not found. */
const notFoundFailure = (tag: NotFoundTag) => {
  if (tag === "MemberNotFound") {
    return new MemberNotFound({ message: "No such member." });
  }
  if (tag === "InviteNotFound") {
    return new InviteNotFound({ message: "No such invite." });
  }
  return new WorkspaceNotFound({ message: "No such workspace." });
};

/** A JSON body from a request Schema; see `RequestNotEncoded` for one that does not encode. */
const encodeBody = <A>(encode: Effect.Effect<A, unknown>) =>
  encode.pipe(
    Effect.map((body) => JSON.stringify(body)),
    Effect.mapError(() => new RequestNotEncoded()),
  );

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
          const readBody =
            response.status === 200 || (response.status === 404 && init.readNotFoundBody === true);
          if (!readBody) {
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

  /**
   * Sends a members or invites request and decodes a 200's body with
   * `decode`. A 404 is read for its tag, among `notFound`; a 404 without
   * one of those (a proxy's page, say) is an unexpected answer, so the app
   * never forgets a workspace because of it.
   */
  const sendForMembers = <A>(
    path: string,
    init: RequestOptions,
    notFound: ReadonlyArray<NotFoundTag>,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ): Effect.Effect<A, MembersCallFailure> =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, { ...init, readNotFoundBody: true });
      if (status === 404) {
        const tag = notFoundTagOf(body);
        if (Option.isSome(tag) && notFound.includes(tag.value)) {
          return yield* notFoundFailure(tag.value);
        }
        return yield* unexpectedAnswer;
      }
      if (status !== 200) {
        return yield* workspaceFailure(status);
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

  /**
   * Sends an invite code request. A 404 is the server's one answer for a
   * code that is unknown, expired, revoked or used up; a 400 means the code
   * was not even a code, which the invite page treats the same.
   */
  const sendForInviteCode = <A>(
    path: string,
    code: string,
    headers: Record<string, string>,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ) =>
    Effect.gen(function* () {
      // A code that does not encode is not a code, which the server would
      // answer with a 400, so it fails the same way without being sent.
      const requestBody = yield* encodeInviteCode({ code }).pipe(
        Effect.mapError(() => new InviteNotFound({ message: "No such invite." })),
      );
      const { status, body } = yield* send(
        path,
        jsonRequest("POST", JSON.stringify(requestBody), headers),
      );
      if (status === 200) {
        return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }
      if (status === 404 || status === 400) {
        return yield* new InviteNotFound({ message: "No such invite." });
      }
      if (status === 401) {
        return yield* new NotSignedIn({ message: "Sign in to continue." });
      }
      return yield* new ServerUnreachable({
        reason: status === 503 ? "unavailable" : "unexpected-answer",
      });
    });

  const changeMember = (
    token: string,
    workspaceId: string,
    userId: string,
    change: ChangeMemberRequest,
  ) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeChangeMember(change));
      return yield* sendForMembers(
        workspaceMemberPath(workspaceId, userId),
        jsonRequest("PATCH", body, bearer(token)),
        ["WorkspaceNotFound", "MemberNotFound"],
        decodeMember,
      );
    });

  return ServerApi.of({
    exchangeCode: (code, codeVerifier) =>
      Effect.gen(function* () {
        // The exact body the server's Electron plugin reads, and that its
        // own client sends: the identifier inside the code, the state, and
        // the verifier.
        const { status, body } = yield* send(
          desktopCodeExchangePath,
          jsonRequest(
            "POST",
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
      send(signOutPath, jsonRequest("POST", "{}", bearer(token))).pipe(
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
        workspacePath(workspaceId),
        jsonRequest("PATCH", JSON.stringify({ name }), bearer(token)),
        decodeWorkspace,
      ),

    listMembers: (token, workspaceId) =>
      sendForMembers(
        workspaceMembersPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        ["WorkspaceNotFound"],
        decodeMemberList,
      ),

    // Exactly one key in each body: the server refuses a change of both.
    changeMemberRole: (token, workspaceId, userId, role) =>
      changeMember(token, workspaceId, userId, { role }),

    setGuestAccessEnd: (token, workspaceId, userId, accessEndsAt) =>
      changeMember(token, workspaceId, userId, { accessEndsAt }),

    removeMember: (token, workspaceId, userId) =>
      sendForMembers(
        workspaceMemberPath(workspaceId, userId),
        bodylessJsonRequest("DELETE", bearer(token)),
        ["WorkspaceNotFound", "MemberNotFound"],
        decodeMemberList,
      ),

    leaveWorkspace: (token, workspaceId) =>
      sendForMembers(
        leaveWorkspacePath(workspaceId),
        bodylessJsonRequest("POST", bearer(token)),
        ["WorkspaceNotFound"],
        decodeWorkspaceList,
      ),

    listInvites: (token, workspaceId) =>
      sendForMembers(
        workspaceInvitesPath(workspaceId),
        { method: "GET", headers: bearer(token) },
        ["WorkspaceNotFound"],
        decodeInviteList,
      ),

    createInvite: (token, workspaceId, invite) =>
      Effect.gen(function* () {
        // The end date's key is left out of a link that has none.
        const body = yield* encodeBody(
          encodeCreateInvite(
            invite.guestAccessEndsAt === null
              ? { role: invite.role }
              : { role: invite.role, guestAccessEndsAt: invite.guestAccessEndsAt },
          ),
        );
        return yield* sendForMembers(
          workspaceInvitesPath(workspaceId),
          jsonRequest("POST", body, bearer(token)),
          ["WorkspaceNotFound"],
          decodeCreatedInvite,
        );
      }),

    revokeInvite: (token, workspaceId, inviteId) =>
      sendForMembers(
        workspaceInvitePath(workspaceId, inviteId),
        bodylessJsonRequest("DELETE", bearer(token)),
        ["WorkspaceNotFound", "InviteNotFound"],
        decodeInviteList,
      ),

    previewInvite: (code) =>
      sendForInviteCode(invitePreviewPath, code, {}, decodeInvitePreview).pipe(
        // The preview needs no sign-in, so a 401 from it makes no sense.
        Effect.catchTag("NotSignedIn", () => Effect.fail(unexpectedAnswer)),
      ),

    acceptInvite: (token, code) =>
      sendForInviteCode(acceptInvitePath, code, bearer(token), decodeAcceptedInvite),
  });
};
