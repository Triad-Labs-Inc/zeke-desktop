import { desktopCodeExchangePath, signOutPath } from "@zeke/shared/desktopSignIn";
import { type RefusalTag, refusalStatuses } from "@zeke/shared/refusalStatuses";
import { serverOriginProblem } from "@zeke/shared/serverOrigins";
import { readInviteCode } from "./deepLinks.ts";
import type { SignInCodeContents } from "./signInCode.ts";
import {
  type AcceptedInvite,
  type ChannelFavoriteSaved,
  type ChannelList,
  type ChannelSequences,
  type ConversationCandidateList,
  type CurrentUser,
  type FoundConversation,
  isRecord,
  type InvitePreview,
  type MemberList,
  type NewSession,
  type OpenedConversation,
  readAcceptedInvite,
  readChannelFavoriteSaved,
  readChannelList,
  readChannelSequences,
  readConversationCandidateList,
  readCurrentUser,
  readFoundConversation,
  readInvitePreview,
  readMemberList,
  readNewSession,
  readOpenedConversation,
  readTagOnly,
  readWorkspace,
  readWorkspaceList,
  type TagOnly,
  type Workspace,
  type WorkspaceList,
} from "./wire.ts";

/**
 * The app's calls to its server, as plain promises that never reject: each
 * resolves with the value or with an {@link ApiFailure} that says what the
 * screen can do about it. It follows the desktop app's transport
 * (`apps/desktop/src/main/serverApi/transport.ts`):
 *
 * - every request says `origin: <scheme>:/`, which Better Auth checks
 *   against its trusted origins (`appTrustedOrigins`), and sends no cookies;
 * - every request that changes something says `content-type:
 *   application/json`, the server's CSRF rule, even with an empty body;
 * - a signed-in request carries `authorization: Bearer <token>`;
 * - only a 401 says the token is dead; a 400, 403, 404, 409 or 429 is our
 *   server's refusal only when its body carries the tag `refusalStatuses`
 *   pairs with that status, so a proxy's error page is never mistaken for
 *   one.
 *
 * Paths stay here, written once; later screens add their calls beside these.
 * Nothing here logs a token, a code or a body.
 */

/** `workspacePath` in `Workspaces.ts`: each id percent-encoded into its own segment. */
const workspacePath = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}`;

const channelPath = (workspaceId: string, channelId: string) =>
  `${workspacePath(workspaceId)}/channels/${encodeURIComponent(channelId)}`;

/** The server paths of `@zeke/shared` this file calls, from Effect-free modules or copied with their source named. */
export const apiPaths = {
  /** `currentUserPath` in `CurrentUser.ts`. */
  currentUser: "/api/me",
  /** `workspacesPath` in `Workspaces.ts`. */
  workspaces: "/api/workspaces",
  /** `invitePreviewPath` in `Invites.ts`. */
  invitePreview: "/api/invites/preview",
  /** `acceptInvitePath` in `Invites.ts`. */
  acceptInvite: "/api/invites/accept",
  codeExchange: desktopCodeExchangePath,
  signOut: signOutPath,
  /** `workspaceChannelsPath` in `Channels.ts`. */
  channels: (workspaceId: string) => `${workspacePath(workspaceId)}/channels`,
  /** `channelSequencesPath` in `Messages.ts`, without positions. */
  channelSequences: (workspaceId: string) => `${workspacePath(workspaceId)}/channel-sequences`,
  /** `channelFavoritePath` in `Channels.ts`. */
  channelFavorite: (workspaceId: string, channelId: string) =>
    `${channelPath(workspaceId, channelId)}/favorite`,
  /** `workspaceMembersPath` in `WorkspaceMembers.ts`. */
  members: (workspaceId: string) => `${workspacePath(workspaceId)}/members`,
  /** `conversationCandidatesPath` in `Conversations.ts`. */
  conversationCandidates: (workspaceId: string) =>
    `${workspacePath(workspaceId)}/conversation-candidates`,
  /** `conversationsPath` in `Conversations.ts`. */
  conversations: (workspaceId: string) => `${workspacePath(workspaceId)}/conversations`,
  /** `findConversationPath` in `Conversations.ts`. */
  findConversation: (workspaceId: string) => `${workspacePath(workspaceId)}/conversations/find`,
  /** `hideConversationPath` in `Conversations.ts`. */
  hideConversation: (workspaceId: string, channelId: string) =>
    `${workspacePath(workspaceId)}/conversations/${encodeURIComponent(channelId)}/hide`,
  /** `liveSocketPath` in `Live.ts`. */
  liveSocket: (workspaceId: string) => `${workspacePath(workspaceId)}/live`,
  /** `liveCheckPath` in `Live.ts`. */
  liveCheck: (workspaceId: string) => `${workspacePath(workspaceId)}/live/check`,
} as const;

/**
 * `liveSocketUrl` in `Live.ts`: the workspace's WebSocket address on the
 * same host, `wss:` for `https:` and `ws:` for `http:`. Written on the
 * text, since React Native's `URL` cannot change a protocol; the origin is
 * one `serverOriginProblem` accepted, so it has no path.
 */
export const liveSocketUrl = (serverOrigin: string, workspaceId: string) =>
  `${serverOrigin.replace(/^http/, "ws")}${apiPaths.liveSocket(workspaceId)}`;

export type ApiFailure =
  /** The token is unknown, expired or signed out: sign in again. */
  | { readonly kind: "unauthorized" }
  /** No answer: no network, the request timed out, or it was cut off. */
  | { readonly kind: "offline"; readonly reason: "network" | "timeout" }
  /** The server, or a proxy before it, could not answer now (5xx, a stray 429, an unexpected status). */
  | { readonly kind: "server"; readonly status: number }
  /** Our server refused, with the tag of its error (`refusalStatuses`). */
  | {
      readonly kind: "refused";
      readonly tag: RefusalTag;
      readonly status: number;
      /** The server's own sentence, kept only for `WorkspaceActionNotAllowed`. */
      readonly message?: string;
    }
  /** The sign-in code was used already or expired (404), or its verifier did not match (400). */
  | { readonly kind: "code_rejected"; readonly reason: "spent-or-expired" | "mismatch" }
  /** A 200 whose body is not what the route answers. */
  | { readonly kind: "invalid_response" };

export type ApiResult<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: ApiFailure };

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  /** The server's origin, as `serverOriginProblem` accepts it. */
  readonly serverOrigin: string;
  /** This build's link scheme, one of `mobileLinkScheme`; the `origin` header is `<scheme>:/`. */
  readonly scheme: string;
  readonly fetch: Fetch;
  /** How long one attempt may take. */
  readonly timeoutMs?: number;
  /** How many more times a `GET` is tried after a network failure or a 502, 503 or 504. */
  readonly getRetries?: number;
  /** Waits before a retry; tests pass one that does not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultTimeoutMs = 15_000;
const defaultGetRetries = 2;
const retryDelaysMs = [400, 1600];

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const ok = <A>(value: A): ApiResult<A> => ({ ok: true, value });
const fail = <A>(error: ApiFailure): ApiResult<A> => ({ ok: false, error });

const refusalStatusSet = new Set<number>(Object.values(refusalStatuses));

const isRefusalTag = (value: unknown): value is RefusalTag =>
  typeof value === "string" && Object.hasOwn(refusalStatuses, value);

/**
 * The failure a non-200 answer of our server's routes stands for. Only
 * the tags in `refusals`, the ones the route can answer, count.
 */
const failureFor = (
  status: number,
  body: unknown,
  refusals: ReadonlyArray<RefusalTag>,
): ApiFailure => {
  if (status === 401) {
    return { kind: "unauthorized" };
  }
  const tag = isRecord(body) ? body["_tag"] : undefined;
  if (isRefusalTag(tag) && refusals.includes(tag) && refusalStatuses[tag] === status) {
    const message = isRecord(body) ? body["message"] : undefined;
    return tag === "WorkspaceActionNotAllowed" && typeof message === "string"
      ? { kind: "refused", tag, status, message }
      : { kind: "refused", tag, status };
  }
  return { kind: "server", status };
};

/** The refusals every route under `/api/workspaces` can answer. */
const workspaceRefusals: ReadonlyArray<RefusalTag> = [
  "WorkspaceActionNotAllowed",
  "InvalidWorkspaceRequest",
];

/**
 * The refusals of a route about one workspace's channels, people or live
 * room: also a workspace the person is no longer in, a channel they can no
 * longer see, and a person no longer in the workspace.
 */
const workspaceItemRefusals: ReadonlyArray<RefusalTag> = [
  ...workspaceRefusals,
  "WorkspaceNotFound",
  "ChannelNotFound",
  "MemberNotFound",
];

/** What an invite route can refuse: a dead code, or a body the server could not read. */
const inviteRefusals: ReadonlyArray<RefusalTag> = ["InviteNotFound", "InvalidWorkspaceRequest"];

const inviteNotFound: ApiFailure = {
  kind: "refused",
  tag: "InviteNotFound",
  status: refusalStatuses.InviteNotFound,
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** A failure worth one more try of a `GET`: no answer, or a 502, 503 or 504. */
const isTransient = (result: ApiResult<Answer>) =>
  !result.ok ||
  result.value.status === 502 ||
  result.value.status === 503 ||
  result.value.status === 504;

interface RequestSpec {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly token?: string;
  /** JSON text; a `POST` without one still says `content-type: application/json`. */
  readonly body?: string;
}

export const createApiClient = (options: ApiClientOptions) => {
  const problem = serverOriginProblem("The server address", options.serverOrigin);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const origin = `${options.scheme}:/`;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const getRetries = options.getRetries ?? defaultGetRetries;
  const sleep = options.sleep ?? realSleep;

  /** One attempt; resolves with the status and, for a 200 or a refusal status, the JSON body. */
  const attempt = async (spec: RequestSpec): Promise<ApiResult<Answer>> => {
    const headers: Record<string, string> = { accept: "application/json", origin };
    if (spec.method !== "GET") {
      headers["content-type"] = "application/json";
    }
    if (spec.token !== undefined) {
      headers["authorization"] = `Bearer ${spec.token}`;
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await options.fetch(`${options.serverOrigin}${spec.path}`, {
        method: spec.method,
        headers,
        ...(spec.body === undefined ? {} : { body: spec.body }),
        credentials: "omit",
        // A redirect could carry the bearer token somewhere else.
        redirect: "error",
        signal: controller.signal,
      });
      const readBody = response.status === 200 || refusalStatusSet.has(response.status);
      // A body that is not JSON reads as no body.
      const body: unknown = readBody ? await response.json().catch(() => undefined) : undefined;
      return ok({ status: response.status, body });
    } catch {
      return fail({ kind: "offline", reason: timedOut ? "timeout" : "network" });
    } finally {
      clearTimeout(timer);
    }
  };

  /** Sends `spec`; a `GET` is tried again after a transient failure, a write never is. */
  const send = async (spec: RequestSpec): Promise<ApiResult<Answer>> => {
    let result = await attempt(spec);
    const retries = spec.method === "GET" ? getRetries : 0;
    for (let retry = 0; retry < retries && isTransient(result); retry += 1) {
      await sleep(retryDelaysMs[retry] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0);
      result = await attempt(spec);
    }
    return result;
  };

  /** Sends to one of our server's routes and reads a 200 with `read`. */
  const call = async <A>(
    spec: RequestSpec,
    refusals: ReadonlyArray<RefusalTag>,
    read: (body: unknown) => A | undefined,
  ): Promise<ApiResult<A>> => {
    const result = await send(spec);
    if (!result.ok) {
      return result;
    }
    const { status, body } = result.value;
    if (status !== 200) {
      return fail(failureFor(status, body, refusals));
    }
    const value = read(body);
    return value === undefined ? fail({ kind: "invalid_response" }) : ok(value);
  };

  /**
   * Sends `{ code }` to an invite route, as the desktop app does: a code
   * the server would refuse as a bad request is not sent at all, and both
   * that and the server's `InvalidWorkspaceRequest` read as `InviteNotFound`,
   * so every dead code looks the same.
   */
  const callWithInviteCode = async <A>(
    path: string,
    code: string,
    token: string | undefined,
    read: (body: unknown) => A | undefined,
  ): Promise<ApiResult<A>> => {
    const trimmed = readInviteCode(code);
    if (trimmed === undefined) {
      return fail(inviteNotFound);
    }
    const result = await call(
      {
        method: "POST",
        path,
        ...(token === undefined ? {} : { token }),
        body: JSON.stringify({ code: trimmed }),
      },
      inviteRefusals,
      read,
    );
    return !result.ok &&
      result.error.kind === "refused" &&
      result.error.tag === "InvalidWorkspaceRequest"
      ? fail(inviteNotFound)
      : result;
  };

  return {
    serverOrigin: options.serverOrigin,

    /**
     * Exchanges the sign-in page's code and the verifier only this app knows
     * for a session of its own, with the exact body Better Auth's Electron
     * plugin reads.
     */
    exchangeSignInCode: async (
      code: SignInCodeContents,
      codeVerifier: string,
    ): Promise<ApiResult<NewSession>> => {
      const result = await send({
        method: "POST",
        path: apiPaths.codeExchange,
        body: JSON.stringify({
          token: code.identifier,
          state: code.state,
          code_verifier: codeVerifier,
        }),
      });
      if (!result.ok) {
        return result;
      }
      const { status, body } = result.value;
      if (status === 404) {
        return fail({ kind: "code_rejected", reason: "spent-or-expired" });
      }
      if (status === 400) {
        return fail({ kind: "code_rejected", reason: "mismatch" });
      }
      if (status !== 200) {
        return fail({ kind: "server", status });
      }
      const session = readNewSession(body);
      return session === undefined ? fail({ kind: "invalid_response" }) : ok(session);
    },

    getCurrentUser: (token: string): Promise<ApiResult<CurrentUser>> =>
      call({ method: "GET", path: apiPaths.currentUser, token }, [], readCurrentUser),

    /**
     * Ends the session on the server. A 401 means it had ended already,
     * which is what was wanted. The app forgets the token whatever this
     * answers.
     */
    signOut: async (token: string): Promise<ApiResult<void>> => {
      const result = await send({ method: "POST", path: apiPaths.signOut, token, body: "{}" });
      if (!result.ok) {
        return result;
      }
      const { status } = result.value;
      return status === 200 || status === 401 ? ok(undefined) : fail({ kind: "server", status });
    },

    listWorkspaces: (token: string): Promise<ApiResult<WorkspaceList>> =>
      call(
        { method: "GET", path: apiPaths.workspaces, token },
        workspaceRefusals,
        readWorkspaceList,
      ),

    createWorkspace: (token: string, name: string): Promise<ApiResult<Workspace>> =>
      call(
        { method: "POST", path: apiPaths.workspaces, token, body: JSON.stringify({ name }) },
        workspaceRefusals,
        readWorkspace,
      ),

    /** What an invite is for. Needs no sign-in, so a 401 is just an unexpected answer. */
    previewInvite: async (code: string): Promise<ApiResult<InvitePreview>> => {
      const result = await callWithInviteCode(
        apiPaths.invitePreview,
        code,
        undefined,
        readInvitePreview,
      );
      return !result.ok && result.error.kind === "unauthorized"
        ? fail({ kind: "server", status: 401 })
        : result;
    },

    /**
     * Joins the invite's workspace. A member of it gets `alreadyMember:
     * true`, even for a link that is no longer valid, so accepting again
     * after a lost answer is harmless.
     */
    acceptInvite: (token: string, code: string): Promise<ApiResult<AcceptedInvite>> =>
      callWithInviteCode(apiPaths.acceptInvite, code, token, readAcceptedInvite),

    /** The person's channels and the conversations of their lists. */
    listChannels: (token: string, workspaceId: string): Promise<ApiResult<ChannelList>> =>
      call(
        { method: "GET", path: apiPaths.channels(workspaceId), token },
        workspaceItemRefusals,
        readChannelList,
      ),

    /** Each channel's latest sequence and the person's read state: the one place unread counts come from. */
    listChannelSequences: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<ChannelSequences>> =>
      call(
        { method: "GET", path: apiPaths.channelSequences(workspaceId), token },
        workspaceItemRefusals,
        readChannelSequences,
      ),

    listMembers: (token: string, workspaceId: string): Promise<ApiResult<MemberList>> =>
      call(
        { method: "GET", path: apiPaths.members(workspaceId), token },
        workspaceItemRefusals,
        readMemberList,
      ),

    listConversationCandidates: (
      token: string,
      workspaceId: string,
    ): Promise<ApiResult<ConversationCandidateList>> =>
      call(
        { method: "GET", path: apiPaths.conversationCandidates(workspaceId), token },
        workspaceItemRefusals,
        readConversationCandidateList,
      ),

    /** The conversation of the person and `userIds` (the others only), without starting one. */
    findConversation: (
      token: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Promise<ApiResult<FoundConversation>> =>
      call(
        {
          method: "POST",
          path: apiPaths.findConversation(workspaceId),
          token,
          body: JSON.stringify({ userIds }),
        },
        workspaceItemRefusals,
        readFoundConversation,
      ),

    /** Starts the conversation of the person and `userIds`, or opens the one they have. */
    startConversation: (
      token: string,
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ): Promise<ApiResult<OpenedConversation>> =>
      call(
        {
          method: "POST",
          path: apiPaths.conversations(workspaceId),
          token,
          body: JSON.stringify({ userIds }),
        },
        workspaceItemRefusals,
        readOpenedConversation,
      ),

    /** Hides a conversation from Home until its next message. */
    hideConversation: (
      token: string,
      workspaceId: string,
      channelId: string,
    ): Promise<ApiResult<TagOnly<"ConversationHidden">>> =>
      call(
        { method: "POST", path: apiPaths.hideConversation(workspaceId, channelId), token },
        workspaceItemRefusals,
        readTagOnly("ConversationHidden"),
      ),

    setChannelFavorite: (
      token: string,
      workspaceId: string,
      channelId: string,
      favorite: boolean,
    ): Promise<ApiResult<ChannelFavoriteSaved>> =>
      call(
        {
          method: "PUT",
          path: apiPaths.channelFavorite(workspaceId, channelId),
          token,
          body: JSON.stringify({ favorite }),
        },
        workspaceItemRefusals,
        readChannelFavoriteSaved,
      ),

    /** The regular check that keeps a live connection (`liveCheckPath`). */
    checkLive: (token: string, workspaceId: string): Promise<ApiResult<TagOnly<"LiveChecked">>> =>
      call(
        { method: "POST", path: apiPaths.liveCheck(workspaceId), token },
        workspaceItemRefusals,
        readTagOnly("LiveChecked"),
      ),
  };
};

export type ApiClient = ReturnType<typeof createApiClient>;
