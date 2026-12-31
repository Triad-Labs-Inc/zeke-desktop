import {
  type ChannelNotFound,
  connectedAgentDmPath,
  ConnectedAgentDetails,
  ConnectedAgentDmSaved,
  ConnectedAgentEnded,
  type ConnectedAgentNotFound,
  connectedAgentPath,
  ConnectedAgents,
  ConnectedAgentSaved,
  connectedAgentsPath,
  type ConnectedAgentWorkspaceChanged,
  connectedAgentWorkspacesPath,
  SetConnectedAgentAccessRequest,
  SetConnectedAgentWorkspacesRequest,
  SetWorkspaceConnectedAgentsRequest,
  WorkspaceConnectedAgents,
  workspaceConnectedAgentsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  connectedAgentWorkspaceChanged,
  noSuchChannel,
  noSuchConnectedAgent,
  noSuchWorkspace,
  notAllowedOrInvalid,
  refusalTagOf,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  failureFor,
  jsonRequest,
  type RequestOptions,
  type ServerApiTransport,
  unexpectedAnswer,
} from "./transport.ts";
import { type RequestNotEncoded, RouteMissing, type WorkspaceCallFailure } from "./types.ts";

const decodeList = Schema.decodeUnknownEffect(ConnectedAgents);
const decodeDetails = Schema.decodeUnknownEffect(ConnectedAgentDetails);
const decodeSaved = Schema.decodeUnknownEffect(ConnectedAgentSaved);
const decodeDmSaved = Schema.decodeUnknownEffect(ConnectedAgentDmSaved);
const decodeEnded = Schema.decodeUnknownEffect(ConnectedAgentEnded);
const decodeSwitch = Schema.decodeUnknownEffect(WorkspaceConnectedAgents);
const encodeAccess = Schema.encodeEffect(SetConnectedAgentAccessRequest);
const encodeWorkspaces = Schema.encodeEffect(SetConnectedAgentWorkspacesRequest);
const encodeSwitch = Schema.encodeEffect(SetWorkspaceConnectedAgentsRequest);

/** `RouteMissing`: the server has connected agents off, or is from before them. */
export type ConnectedAgentsCallFailure =
  | WorkspaceCallFailure
  | RouteMissing
  | RequestNotEncoded
  | ChannelNotFound
  | ConnectedAgentNotFound
  | ConnectedAgentWorkspaceChanged;

type Call<A> = Effect.Effect<A, ConnectedAgentsCallFailure>;

/** `ConnectedAgents.ts` in `@zeke/shared` says each route. */
export interface ConnectedAgentsApi {
  listConnectedAgents(token: string): Call<ConnectedAgents>;
  readConnectedAgent(token: string, agentId: string): Call<ConnectedAgentDetails>;
  setConnectedAgentAccess(
    token: string,
    agentId: string,
    access: SetConnectedAgentAccessRequest,
  ): Call<ConnectedAgentSaved>;
  setConnectedAgentWorkspaces(
    token: string,
    agentId: string,
    choice: SetConnectedAgentWorkspacesRequest,
  ): Call<ConnectedAgentSaved>;
  setConnectedAgentDm(
    token: string,
    agentId: string,
    workspaceId: string,
    conversationId: string,
    isOpen: boolean,
  ): Call<ConnectedAgentDmSaved>;
  disconnectConnectedAgent(token: string, agentId: string): Call<ConnectedAgentEnded>;
  readWorkspaceConnectedAgents(token: string, workspaceId: string): Call<WorkspaceConnectedAgents>;
  setWorkspaceConnectedAgents(
    token: string,
    workspaceId: string,
    change: SetWorkspaceConnectedAgentsRequest,
  ): Call<WorkspaceConnectedAgents>;
}

const refusals = [
  ...notAllowedOrInvalid,
  noSuchWorkspace,
  noSuchChannel,
  noSuchConnectedAgent,
  connectedAgentWorkspaceChanged,
];

const read = (token: string): RequestOptions => ({ method: "GET", headers: bearer(token) });

export const makeConnectedAgentsApi = ({ send }: ServerApiTransport): ConnectedAgentsApi => {
  const call = <A>(
    path: string,
    request: RequestOptions,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ): Call<A> =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, { ...request, readRefusalBody: true });
      if (status === 404 && refusalTagOf(body) === undefined) {
        return yield* new RouteMissing();
      }
      if (status !== 200) {
        return yield* Effect.fail(failureFor(status, body, refusals));
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

  return {
    listConnectedAgents: (token) => call(connectedAgentsPath, read(token), decodeList),
    readConnectedAgent: (token, agentId) =>
      call(connectedAgentPath(agentId), read(token), decodeDetails),
    setConnectedAgentAccess: (token, agentId, access) =>
      Effect.flatMap(encodeBody(encodeAccess(access)), (body) =>
        call(connectedAgentPath(agentId), jsonRequest("PATCH", body, bearer(token)), decodeSaved),
      ),
    setConnectedAgentWorkspaces: (token, agentId, choice) =>
      Effect.flatMap(encodeBody(encodeWorkspaces(choice)), (body) =>
        call(
          connectedAgentWorkspacesPath(agentId),
          jsonRequest("PUT", body, bearer(token)),
          decodeSaved,
        ),
      ),
    setConnectedAgentDm: (token, agentId, workspaceId, conversationId, isOpen) =>
      call(
        connectedAgentDmPath(agentId, workspaceId, conversationId),
        bodylessJsonRequest(isOpen ? "PUT" : "DELETE", bearer(token)),
        decodeDmSaved,
      ),
    disconnectConnectedAgent: (token, agentId) =>
      call(connectedAgentPath(agentId), bodylessJsonRequest("DELETE", bearer(token)), decodeEnded),
    readWorkspaceConnectedAgents: (token, workspaceId) =>
      call(workspaceConnectedAgentsPath(workspaceId), read(token), decodeSwitch),
    setWorkspaceConnectedAgents: (token, workspaceId, change) =>
      Effect.flatMap(encodeBody(encodeSwitch(change)), (body) =>
        call(
          workspaceConnectedAgentsPath(workspaceId),
          jsonRequest("PATCH", body, bearer(token)),
          decodeSwitch,
        ),
      ),
  };
};
