import {
  type AgentAccessChanged,
  agentAccessSeen,
  agentPlacesSeen,
  type AgentConnection,
  type AgentWorkspace,
  type AgentWorkspaceNotAllowed,
  type ConnectedAgentsTurnedOff,
  type Database,
  type DatabaseError,
  endAgentConnection,
  findAgentConnection,
  findAgentWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  listAgentConnections,
  listConversationDirectory,
  listOpenAgentConversations,
  listWorkspacesForAgent,
  type NoAgentConnection,
  type NoChannelAccess,
  type NotAWorkspaceMember,
  readConnectedAgentsSetting,
  setAgentConnectionAccess,
  setAgentConnectionWorkspaces,
  setAgentConversationOpen,
  setConnectedAgentsEnabled,
  type WorkspaceForAgent,
  type WorkspaceRoleNotAllowed,
} from "@zeke/db";
import {
  type ConnectedAgent,
  ConnectedAgentDetails,
  ConnectedAgentDmSaved,
  ConnectedAgentEnded,
  ConnectedAgentNotFound,
  ConnectedAgents,
  ConnectedAgentSaved,
  connectedAgentsPath,
  ConnectedAgentWorkspaceChanged,
  InvalidWorkspaceRequest,
  SetConnectedAgentAccessRequest,
  SetConnectedAgentWorkspacesRequest,
  SetWorkspaceConnectedAgentsRequest,
  WorkspaceConnectedAgents,
  workspacesPath,
} from "@zeke/shared/Server";
import { ByteSize, DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "../channelLists.ts";
import { channelNotFound } from "../Channels.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "../jsonRoutes.ts";
import { runOn, writeFailures } from "../Workspaces.ts";
import { mcpResourceOf } from "./agentAddresses.ts";
import { appIdentityOf } from "./appIdentity.ts";
import type { ApprovalsDeps } from "./approvals.ts";

/**
 * Settings › Connected agents, for the signed-in person's own desktop app
 * (`ConnectedAgents.ts` in `@zeke/shared` says each route), and the
 * workspace's switch for its owners and admins.
 *
 * A route starts from the session, never from an agent's token: those are
 * no session, so an agent cannot give itself more. A connection is looked
 * up by the session's person, and a DM through the person's own
 * membership and channel access.
 */

const encodeList = HttpServerResponse.schemaJson(ConnectedAgents);
const encodeDetails = HttpServerResponse.schemaJson(ConnectedAgentDetails);
const encodeSaved = HttpServerResponse.schemaJson(ConnectedAgentSaved);
const encodeDmSaved = HttpServerResponse.schemaJson(ConnectedAgentDmSaved);
const encodeEnded = HttpServerResponse.schemaJson(ConnectedAgentEnded);
const encodeSwitch = HttpServerResponse.schemaJson(WorkspaceConnectedAgents);

const invalidRequest = new InvalidWorkspaceRequest({
  message: "This is not a setting of a connected agent.",
});

/** Room for the ids of every workspace someone is in, which what they were shown names too. */
const workspacesMaxBody = ByteSize.kibibytes(64);

const workspaceChanged = Effect.fail(
  new ConnectedAgentWorkspaceChanged({
    message: "Something changed since this agent was read.",
  }),
);

const settingsFailures = {
  ...writeFailures,
  NoAgentConnection: () =>
    Effect.fail(new ConnectedAgentNotFound({ message: "This agent is not connected." })),
  AgentAccessChanged: () => workspaceChanged,
  AgentWorkspaceNotAllowed: () => workspaceChanged,
  ConnectedAgentsTurnedOff: () => workspaceChanged,
  NoChannelAccess: () => Effect.fail(channelNotFound),
};

type DatabaseRefusal =
  | AgentAccessChanged
  | AgentWorkspaceNotAllowed
  | ConnectedAgentsTurnedOff
  | DatabaseError
  | NoAgentConnection
  | NoChannelAccess
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed;

const agentOf = (
  connection: AgentConnection,
  workspaces: ReadonlyArray<WorkspaceForAgent>,
): ConnectedAgent => {
  const { name, verified } = appIdentityOf(connection.app);
  return {
    id: connection.id,
    name,
    verified,
    canSend: connection.canSend,
    canEdit: connection.canEdit,
    allWorkspaces: connection.allWorkspaces,
    connectedAt: DateTime.fromDateUnsafe(connection.createdAt),
    lastUsedAt:
      connection.lastUsedAt === null ? null : DateTime.fromDateUnsafe(connection.lastUsedAt),
    seen: agentAccessSeen(connection, workspaces),
    placesSeen: agentPlacesSeen(connection, workspaces),
    workspaces,
  };
};

const dmsIn = (workspace: AgentWorkspace) =>
  Effect.gen(function* () {
    const open = yield* listOpenAgentConversations(workspace);
    // An open DM shows even while it is hidden and empty, so it can be closed.
    const directory = yield* listConversationDirectory(workspace.member, open);
    return {
      workspaceId: workspace.member.workspaceId,
      conversations: [...directory.listed, ...directory.hidden].map((conversation) => ({
        id: conversation.id,
        people: conversation.people,
        slackPeople: wireConversationSlackPeople(conversation.slackPeople),
        isOpen: open.includes(conversation.id),
      })),
    };
  });

export const makeAgentSettingsRoutes = (
  deps: Pick<ApprovalsDeps, "database" | "currentSession"> & { readonly publicOrigin: string },
) => {
  const onDatabase = runOn(deps.database);
  const run = <A>(query: Effect.Effect<A, DatabaseRefusal, Database>) =>
    onDatabase(query).pipe(Effect.catchTags(settingsFailures));
  const signedIn = Effect.map(deps.currentSession, (session) => session.user.id);

  const connectionOf = (agentId: string) =>
    Effect.gen(function* () {
      const userId = yield* signedIn;
      return yield* run(findAgentConnection({ connectionId: agentId, userId }));
    });

  const saved = (connection: AgentConnection) =>
    Effect.gen(function* () {
      const workspaces = yield* run(
        listWorkspacesForAgent({ userId: connection.userId, connection }),
      );
      return yield* encodeSaved(
        { _tag: "ConnectedAgentSaved", agent: agentOf(connection, workspaces) },
        privateResponse,
      );
    });

  const list = Effect.gen(function* () {
    const connections = yield* run(listAgentConnections(yield* signedIn));
    return yield* encodeList(
      {
        _tag: "ConnectedAgents",
        address: mcpResourceOf(deps.publicOrigin),
        agents: connections.map((one) => agentOf(one.connection, one.workspaces)),
      },
      privateResponse,
    );
  });

  const details = (agentId: string) =>
    Effect.gen(function* () {
      const connection = yield* connectionOf(agentId);
      const workspaces = yield* run(
        listWorkspacesForAgent({ userId: connection.userId, connection }),
      );
      const dms = yield* Effect.forEach(
        workspaces.filter((workspace) => workspace.allowed && !workspace.turnedOff),
        (workspace) =>
          run(
            findAgentWorkspace(connection, workspace.id).pipe(
              Effect.flatMap(dmsIn),
              // It stopped working there since the list above was read.
              Effect.catchTags({
                NotAWorkspaceMember: () => Effect.succeed(undefined),
                ConnectedAgentsTurnedOff: () => Effect.succeed(undefined),
                AgentWorkspaceNotAllowed: () => Effect.succeed(undefined),
              }),
            ),
          ),
        { concurrency: 3 },
      );
      return yield* encodeDetails(
        {
          _tag: "ConnectedAgentDetails",
          agent: agentOf(connection, workspaces),
          dms: dms.filter((one) => one !== undefined),
        },
        privateResponse,
      );
    });

  const setAccess = (agentId: string) =>
    Effect.gen(function* () {
      const connection = yield* connectionOf(agentId);
      const access = yield* decodeJsonBody(SetConnectedAgentAccessRequest, invalidRequest, {
        maxBodySize: workspacesMaxBody,
      });
      return yield* saved(yield* run(setAgentConnectionAccess(connection, access)));
    });

  const setWorkspaces = (agentId: string) =>
    Effect.gen(function* () {
      const connection = yield* connectionOf(agentId);
      const choice = yield* decodeJsonBody(SetConnectedAgentWorkspacesRequest, invalidRequest, {
        maxBodySize: workspacesMaxBody,
      });
      yield* run(setAgentConnectionWorkspaces(connection, choice));
      return yield* saved(yield* connectionOf(agentId));
    });

  const setDm = (agentId: string, workspaceId: string, conversationId: string, isOpen: boolean) =>
    Effect.gen(function* () {
      const connection = yield* connectionOf(agentId);
      yield* requireJsonContentType;
      yield* run(
        Effect.gen(function* () {
          const workspace = yield* findAgentWorkspace(connection, workspaceId);
          const access = yield* findChannelAccess(workspace.member, conversationId);
          yield* setAgentConversationOpen(workspace, access, isOpen);
        }),
      );
      return yield* encodeDmSaved({ _tag: "ConnectedAgentDmSaved", isOpen }, privateResponse);
    });

  const disconnect = (agentId: string) =>
    Effect.gen(function* () {
      const connection = yield* connectionOf(agentId);
      yield* requireJsonContentType;
      yield* run(endAgentConnection(connection));
      return yield* encodeEnded({ _tag: "ConnectedAgentEnded" }, privateResponse);
    });

  const memberOf = (workspaceId: string) =>
    Effect.gen(function* () {
      const userId = yield* signedIn;
      return yield* run(findWorkspaceMember({ workspaceId, userId }));
    });

  const readSwitch = (workspaceId: string) =>
    Effect.gen(function* () {
      const setting = yield* run(readConnectedAgentsSetting(yield* memberOf(workspaceId)));
      return yield* encodeSwitch({ _tag: "WorkspaceConnectedAgents", ...setting }, privateResponse);
    });

  const setSwitch = (workspaceId: string) =>
    Effect.gen(function* () {
      const member = yield* memberOf(workspaceId);
      const change = yield* decodeJsonBody(SetWorkspaceConnectedAgentsRequest, invalidRequest);
      yield* run(
        setConnectedAgentsEnabled(
          member,
          change.enabled,
          change.enabled ? {} : { peopleSeen: change.people },
        ),
      );
      return yield* readSwitch(workspaceId);
    });

  const routeOf = (method: string, segments: ReadonlyArray<string>) => {
    const [agentId, places, workspaceId, dms, conversationId] = segments;
    if (agentId === undefined) {
      return method === "GET" ? list : undefined;
    }
    if (segments.length === 1) {
      return method === "GET"
        ? details(agentId)
        : method === "PATCH"
          ? setAccess(agentId)
          : method === "DELETE"
            ? disconnect(agentId)
            : undefined;
    }
    if (places !== "workspaces") {
      return undefined;
    }
    if (segments.length === 2) {
      return method === "PUT" ? setWorkspaces(agentId) : undefined;
    }
    return segments.length === 5 &&
      dms === "dms" &&
      workspaceId !== undefined &&
      conversationId !== undefined &&
      (method === "PUT" || method === "DELETE")
      ? setDm(agentId, workspaceId, conversationId, method === "PUT")
      : undefined;
  };

  /** The route for `method` at `pathname`, or `undefined` when it is none of these. */
  return (method: string, pathname: string) => {
    const segments = pathname.split("/").map(decodeSegment);
    const [, , , workspaceId, last] = segments;
    const route =
      pathname === connectedAgentsPath || pathname.startsWith(`${connectedAgentsPath}/`)
        ? routeOf(method, segments.slice(connectedAgentsPath.split("/").length))
        : pathname.startsWith(`${workspacesPath}/`) &&
            segments.length === 5 &&
            workspaceId !== undefined &&
            last === "connected-agents"
          ? method === "GET"
            ? readSwitch(workspaceId)
            : method === "PATCH"
              ? setSwitch(workspaceId)
              : undefined
          : undefined;
    return route?.pipe(
      answerFailures,
      // Encoding an answer built here cannot fail, so a failure is a bug.
      Effect.orDie,
      Effect.scoped,
    );
  };
};
