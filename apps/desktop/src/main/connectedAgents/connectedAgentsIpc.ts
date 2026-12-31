import {
  AccountId,
  ConnectedAgent,
  ConnectedAgentDetails,
  ConnectedAgentNotFound,
  ConnectedAgents,
  ConnectedAgentWorkspaceChanged,
  ChannelNotFound,
  NotSignedIn,
  SetConnectedAgentAccessRequest,
  SetConnectedAgentWorkspacesRequest,
  SetWorkspaceConnectedAgentsRequest,
  WorkspaceActionNotAllowed,
  WorkspaceConnectedAgents,
  WorkspaceId,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Context, Effect, Layer, Option, Schema } from "effect";
import type {
  ConnectedAgentDetailsEncoded,
  ConnectedAgentEncoded,
  ConnectedAgentsAnswer,
  ConnectedAgentsEncoded,
  WorkspaceConnectedAgentsEncoded,
} from "../../connectedAgentsIpc.ts";
import { IpcChannel } from "../../ipc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ConnectedAgentsCallFailure } from "../serverApi/connectedAgentsApi.ts";
import { RouteMissing, ServerApi, ServerUnreachable } from "../ServerApi.ts";

/**
 * The main process's answers to the window's calls for connected agents,
 * each asked of the server with the account's own token, which stays here.
 * Nothing is kept: Settings reads again when it is shown. The window is
 * not trusted: its arguments are decoded first, and a bad one asks nothing.
 *
 * Nothing here logs an id or a name: fixed sentences, with a failure's name.
 */

/** What people read when something goes wrong. */
export const connectedAgentsNotices = {
  signedOut: "Sign in again to manage your connected agents.",
  unreachable: "Zeke could not reach the server. Check your connection, then try again.",
  notLoaded: "Zeke could not load this. Try again in a moment.",
  notSaved: "Zeke could not save that. Try again in a moment.",
  notAllowed: "Only owners and admins can change this.",
  workspaceGone: "You are not in that workspace any more.",
  dmGone: "That DM is no longer here.",
  changed: "Something changed in that workspace meanwhile. Here is how it is now.",
} as const;

const Agent = { accountId: AccountId, agentId: Schema.String };
const Workspace = { accountId: AccountId, workspaceId: WorkspaceId };
const decodeAccount = Schema.decodeUnknownOption(Schema.Struct({ accountId: AccountId }));
const decodeAgent = Schema.decodeUnknownOption(Schema.Struct(Agent));
const decodeAccess = Schema.decodeUnknownOption(
  Schema.Struct({ ...Agent, access: SetConnectedAgentAccessRequest }),
);
const decodeWorkspaces = Schema.decodeUnknownOption(
  Schema.Struct({ ...Agent, choice: SetConnectedAgentWorkspacesRequest }),
);
const decodeDm = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Agent,
    workspaceId: WorkspaceId,
    conversationId: Schema.String,
    isOpen: Schema.Boolean,
  }),
);
const decodeWorkspace = Schema.decodeUnknownOption(Schema.Struct(Workspace));
const decodeSwitch = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, change: SetWorkspaceConnectedAgentsRequest }),
);

const encodeList = Schema.encodeSync(ConnectedAgents);
const encodeAgent = Schema.encodeSync(ConnectedAgent);
const encodeDetails = Schema.encodeSync(ConnectedAgentDetails);
const encodeWorkspace = Schema.encodeSync(WorkspaceConnectedAgents);

type Answers<Value> = (input: unknown) => Effect.Effect<ConnectedAgentsAnswer<Value>>;

export interface ConnectedAgentsIpcHandlers {
  readonly [IpcChannel.listConnectedAgents]: Answers<ConnectedAgentsEncoded>;
  readonly [IpcChannel.readConnectedAgent]: Answers<ConnectedAgentDetailsEncoded>;
  readonly [IpcChannel.setConnectedAgentAccess]: Answers<ConnectedAgentEncoded>;
  readonly [IpcChannel.setConnectedAgentWorkspaces]: Answers<ConnectedAgentEncoded>;
  readonly [IpcChannel.setConnectedAgentDm]: Answers<boolean>;
  readonly [IpcChannel.disconnectConnectedAgent]: Answers<null>;
  readonly [IpcChannel.readWorkspaceConnectedAgents]: Answers<WorkspaceConnectedAgentsEncoded>;
  readonly [IpcChannel.setWorkspaceConnectedAgents]: Answers<WorkspaceConnectedAgentsEncoded>;
}

type Otherwise = typeof connectedAgentsNotices.notLoaded | typeof connectedAgentsNotices.notSaved;

const answerFor = (
  failure: ConnectedAgentsCallFailure,
  otherwise: Otherwise,
): ConnectedAgentsAnswer<never> => {
  if (failure instanceof RouteMissing) {
    return { status: "off" };
  }
  if (failure instanceof ConnectedAgentNotFound) {
    return { status: "ended" };
  }
  if (failure instanceof ConnectedAgentWorkspaceChanged) {
    return { status: "changed", message: connectedAgentsNotices.changed };
  }
  if (failure instanceof WorkspaceNotFound) {
    return { status: "changed", message: connectedAgentsNotices.workspaceGone };
  }
  if (failure instanceof ChannelNotFound) {
    return { status: "changed", message: connectedAgentsNotices.dmGone };
  }
  return {
    status: "error",
    message:
      failure instanceof NotSignedIn
        ? connectedAgentsNotices.signedOut
        : failure instanceof WorkspaceActionNotAllowed
          ? connectedAgentsNotices.notAllowed
          : failure instanceof ServerUnreachable && failure.reason !== "unexpected-answer"
            ? connectedAgentsNotices.unreachable
            : otherwise,
  };
};

const makeConnectedAgentsIpcHandlers = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const scope = yield* Effect.scope;

  const answer =
    <Request extends { readonly accountId: string }, Value>(
      decode: (input: unknown) => Option.Option<Request>,
      otherwise: Otherwise,
      ask: (token: string, request: Request) => Effect.Effect<Value, ConnectedAgentsCallFailure>,
    ): Answers<Value> =>
    (input) =>
      Effect.gen(function* (): Effect.fn.Return<ConnectedAgentsAnswer<Value>> {
        const request = decode(input);
        if (Option.isNone(request)) {
          yield* Effect.logWarning(
            "The window sent a connected agents request that is not valid; nothing was done.",
          );
          return { status: "error", message: otherwise };
        }
        const sessions = yield* accounts.signedInSessions;
        const { accountId } = request.value;
        const token = sessions.find((session) => session.accountId === accountId)?.token;
        if (token === undefined) {
          const { accounts: known } = yield* accounts.view;
          const status = known.find((account) => account.id === accountId)?.status;
          return {
            status: "error",
            message:
              status === "unreachable"
                ? connectedAgentsNotices.unreachable
                : status === "checking"
                  ? otherwise
                  : connectedAgentsNotices.signedOut,
          };
        }
        return yield* ask(token, request.value).pipe(
          Effect.map((value) => ({ status: "done", value }) as const),
          Effect.catch((failure) =>
            Effect.gen(function* () {
              if (!(failure instanceof RouteMissing)) {
                yield* Effect.logWarning(
                  `A connected agents call failed: ${describeFailure(failure)}`,
                );
              }
              if (failure instanceof NotSignedIn) {
                yield* Effect.forkIn(accounts.checkAccounts, scope);
              }
              return answerFor(failure, otherwise);
            }),
          ),
        );
      });

  const { notLoaded, notSaved } = connectedAgentsNotices;
  const handlers: ConnectedAgentsIpcHandlers = {
    [IpcChannel.listConnectedAgents]: answer(decodeAccount, notLoaded, (token) =>
      Effect.map(server.listConnectedAgents(token), encodeList),
    ),
    [IpcChannel.readConnectedAgent]: answer(decodeAgent, notLoaded, (token, { agentId }) =>
      Effect.map(server.readConnectedAgent(token, agentId), encodeDetails),
    ),
    [IpcChannel.setConnectedAgentAccess]: answer(
      decodeAccess,
      notSaved,
      (token, { agentId, access }) =>
        Effect.map(server.setConnectedAgentAccess(token, agentId, access), (saved) =>
          encodeAgent(saved.agent),
        ),
    ),
    [IpcChannel.setConnectedAgentWorkspaces]: answer(
      decodeWorkspaces,
      notSaved,
      (token, { agentId, choice }) =>
        Effect.map(server.setConnectedAgentWorkspaces(token, agentId, choice), (saved) =>
          encodeAgent(saved.agent),
        ),
    ),
    [IpcChannel.setConnectedAgentDm]: answer(
      decodeDm,
      notSaved,
      (token, { agentId, workspaceId, conversationId, isOpen }) =>
        Effect.map(
          server.setConnectedAgentDm(token, agentId, workspaceId, conversationId, isOpen),
          (saved) => saved.isOpen,
        ),
    ),
    [IpcChannel.disconnectConnectedAgent]: answer(decodeAgent, notSaved, (token, { agentId }) =>
      Effect.as(server.disconnectConnectedAgent(token, agentId), null),
    ),
    [IpcChannel.readWorkspaceConnectedAgents]: answer(
      decodeWorkspace,
      notLoaded,
      (token, { workspaceId }) =>
        Effect.map(server.readWorkspaceConnectedAgents(token, workspaceId), encodeWorkspace),
    ),
    [IpcChannel.setWorkspaceConnectedAgents]: answer(
      decodeSwitch,
      notSaved,
      (token, { workspaceId, change }) =>
        Effect.map(server.setWorkspaceConnectedAgents(token, workspaceId, change), encodeWorkspace),
    ),
  };
  return handlers;
});

export class ConnectedAgentsCalls extends Context.Service<
  ConnectedAgentsCalls,
  ConnectedAgentsIpcHandlers
>()("@zeke/desktop/ConnectedAgentsCalls") {
  static readonly layer = Layer.effect(ConnectedAgentsCalls, makeConnectedAgentsIpcHandlers);
}
