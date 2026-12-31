import type {
  ConnectedAgent,
  ConnectedAgentDetails,
  ConnectedAgents,
  SetConnectedAgentAccessRequest,
  SetConnectedAgentWorkspacesRequest,
  SetWorkspaceConnectedAgentsRequest,
  WorkspaceConnectedAgents,
} from "@zeke/shared";

/**
 * The IPC of Settings › Connected agents and the workspace's switch, apart
 * from `ipc.ts` (which spreads these names into `IpcChannel` and whose
 * `ZekeApi` extends {@link ConnectedAgentsZekeApi}), so that file stays small.
 */
export const ConnectedAgentsIpcChannel = {
  listConnectedAgents: "connected-agents:list",
  readConnectedAgent: "connected-agents:read",
  setConnectedAgentAccess: "connected-agents:set-access",
  setConnectedAgentWorkspaces: "connected-agents:set-workspaces",
  setConnectedAgentDm: "connected-agents:set-dm",
  disconnectConnectedAgent: "connected-agents:disconnect",
  readWorkspaceConnectedAgents: "connected-agents:read-workspace",
  setWorkspaceConnectedAgents: "connected-agents:set-workspace",
} as const;

/** The channels the window invokes for connected agents. */
export const connectedAgentsChannels = Object.values(ConnectedAgentsIpcChannel);

export type ConnectedAgentsChannel = (typeof connectedAgentsChannels)[number];

export type ConnectedAgentsEncoded = typeof ConnectedAgents.Encoded;
export type ConnectedAgentEncoded = typeof ConnectedAgent.Encoded;
export type ConnectedAgentDetailsEncoded = typeof ConnectedAgentDetails.Encoded;
export type ConnectedAgentDmEncoded =
  ConnectedAgentDetailsEncoded["dms"][number]["conversations"][number];
export type WorkspaceConnectedAgentsEncoded = typeof WorkspaceConnectedAgents.Encoded;

/**
 * What a call answers, never a thrown error across IPC. `off`: the server
 * has connected agents turned off, or is from before them, so nothing of
 * them is shown. `ended`: this agent is not connected any more. `changed`:
 * a workspace named was turned off or must be allowed again by now, so
 * what is on screen is out of date. `error` keeps what was there.
 */
export type ConnectedAgentsAnswer<Value> =
  | { readonly status: "done"; readonly value: Value }
  | { readonly status: "off" }
  | { readonly status: "ended" }
  | { readonly status: "changed" | "error"; readonly message: string };

/** What `window.zeke` offers for connected agents; each call names its account. */
export interface ConnectedAgentsZekeApi {
  /** The account's connected agents, last used first, and the address to connect one to. */
  listConnectedAgents(accountId: string): Promise<ConnectedAgentsAnswer<ConnectedAgentsEncoded>>;
  /** One agent, with the DMs that can be opened to it. */
  readConnectedAgent(
    accountId: string,
    agentId: string,
  ): Promise<ConnectedAgentsAnswer<ConnectedAgentDetailsEncoded>>;
  setConnectedAgentAccess(
    accountId: string,
    agentId: string,
    access: SetConnectedAgentAccessRequest,
  ): Promise<ConnectedAgentsAnswer<ConnectedAgentEncoded>>;
  setConnectedAgentWorkspaces(
    accountId: string,
    agentId: string,
    choice: SetConnectedAgentWorkspacesRequest,
  ): Promise<ConnectedAgentsAnswer<ConnectedAgentEncoded>>;
  setConnectedAgentDm(
    accountId: string,
    agentId: string,
    workspaceId: string,
    conversationId: string,
    isOpen: boolean,
  ): Promise<ConnectedAgentsAnswer<boolean>>;
  disconnectConnectedAgent(
    accountId: string,
    agentId: string,
  ): Promise<ConnectedAgentsAnswer<null>>;
  /** The workspace's own switch, for its owners and admins. */
  readWorkspaceConnectedAgents(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectedAgentsAnswer<WorkspaceConnectedAgentsEncoded>>;
  setWorkspaceConnectedAgents(
    accountId: string,
    workspaceId: string,
    change: SetWorkspaceConnectedAgentsRequest,
  ): Promise<ConnectedAgentsAnswer<WorkspaceConnectedAgentsEncoded>>;
}
