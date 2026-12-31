import type {
  ConnectedAgentDetailsEncoded,
  ConnectedAgentEncoded,
  ConnectedAgentsAnswer,
  ConnectedAgentsEncoded,
  ConnectedAgentsZekeApi,
  WorkspaceConnectedAgentsEncoded,
} from "../src/connectedAgentsIpc.ts";

/**
 * Connected agents' part of the fake `window.zeke` (`stubZeke`): each call
 * records itself in `connectedAgentCalls`, and is answered by the function
 * of its name in `connectedAgents`. A server without the feature by default.
 */

type Answers = {
  readonly [Name in keyof ConnectedAgentsZekeApi]?: (
    ...args: Parameters<ConnectedAgentsZekeApi[Name]>
  ) => Awaited<ReturnType<ConnectedAgentsZekeApi[Name]>> | ReturnType<ConnectedAgentsZekeApi[Name]>;
};

export interface FakeConnectedAgentsOptions {
  readonly connectedAgents?: Answers;
}

export const done = <Value>(value: Value): ConnectedAgentsAnswer<Value> => ({
  status: "done",
  value,
});

const off = { status: "off" } as const;

export function fakeConnectedAgentsApi({ connectedAgents = {} }: FakeConnectedAgentsOptions) {
  const connectedAgentCalls: Array<{ name: string; args: ReadonlyArray<unknown> }> = [];
  const record = (name: string, args: ReadonlyArray<unknown>) => {
    connectedAgentCalls.push({ name, args });
  };
  const api: ConnectedAgentsZekeApi = {
    listConnectedAgents: async (...args) => {
      record("listConnectedAgents", args);
      return (await connectedAgents.listConnectedAgents?.(...args)) ?? off;
    },
    readConnectedAgent: async (...args) => {
      record("readConnectedAgent", args);
      return (await connectedAgents.readConnectedAgent?.(...args)) ?? off;
    },
    setConnectedAgentAccess: async (...args) => {
      record("setConnectedAgentAccess", args);
      return (await connectedAgents.setConnectedAgentAccess?.(...args)) ?? off;
    },
    setConnectedAgentWorkspaces: async (...args) => {
      record("setConnectedAgentWorkspaces", args);
      return (await connectedAgents.setConnectedAgentWorkspaces?.(...args)) ?? off;
    },
    setConnectedAgentDm: async (...args) => {
      record("setConnectedAgentDm", args);
      return (await connectedAgents.setConnectedAgentDm?.(...args)) ?? off;
    },
    disconnectConnectedAgent: async (...args) => {
      record("disconnectConnectedAgent", args);
      return (await connectedAgents.disconnectConnectedAgent?.(...args)) ?? off;
    },
    readWorkspaceConnectedAgents: async (...args) => {
      record("readWorkspaceConnectedAgents", args);
      return (await connectedAgents.readWorkspaceConnectedAgents?.(...args)) ?? off;
    },
    setWorkspaceConnectedAgents: async (...args) => {
      record("setWorkspaceConnectedAgents", args);
      return (await connectedAgents.setWorkspaceConnectedAgents?.(...args)) ?? off;
    },
  };
  return { api, connectedAgentCalls };
}

export const fakeAgent = (more: Partial<ConnectedAgentEncoded> = {}): ConnectedAgentEncoded => ({
  id: "agent-claude-code",
  name: "Claude Code",
  verified: { kind: "known" },
  canSend: true,
  canEdit: true,
  allWorkspaces: false,
  connectedAt: new Date(Date.now() - 86_400_000).toISOString(),
  lastUsedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  seen: "seen-1",
  placesSeen: "places-1",
  workspaces: [],
  ...more,
});

export const fakeAgentList = (
  agents: ReadonlyArray<ConnectedAgentEncoded>,
): ConnectedAgentsEncoded => ({
  _tag: "ConnectedAgents",
  address: "https://zeke.example.com/mcp",
  agents,
});

export const fakeAgentDetails = (
  agent: ConnectedAgentEncoded,
  dms: ConnectedAgentDetailsEncoded["dms"] = [],
): ConnectedAgentDetailsEncoded => ({ _tag: "ConnectedAgentDetails", agent, dms });

export const fakeWorkspaceSwitch = (
  enabled: boolean,
  people: number,
): WorkspaceConnectedAgentsEncoded => ({ _tag: "WorkspaceConnectedAgents", enabled, people });
