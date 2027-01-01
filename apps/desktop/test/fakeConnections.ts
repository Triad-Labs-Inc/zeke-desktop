import type { ConnectionToolGroup } from "@zeke/shared/connectionRules";
import type { DirectoryApp } from "../src/connectionDirectory/directoryApp.ts";
import type {
  ConnectionEncoded,
  ConnectionsAnswer,
  ConnectionsNotice,
  ConnectionsOverview,
  ConnectionsStorage,
  ConnectionsZekeApi,
  ConnectionToolEncoded,
} from "../src/connectionsIpc.ts";
import { summaryOf } from "../src/connectionSummary.ts";

/**
 * Connections' part of the fake `window.zeke` (`stubZeke`): each call records
 * itself in `connectionCalls`, and is answered by the function of its name in
 * `connections`. Connections are off by default, as in the app.
 */

type Calls = Omit<ConnectionsZekeApi, "onConnectionsNotice">;

export type ConnectionsAnswers = {
  readonly [Name in keyof Calls]?: (
    ...args: Parameters<Calls[Name]>
  ) => Awaited<ReturnType<Calls[Name]>> | ReturnType<Calls[Name]>;
};

export interface FakeConnectionsOptions {
  readonly connections?: ConnectionsAnswers;
}

export const answered = <Value>(value: Value): ConnectionsAnswer<Value> => ({
  status: "done",
  value,
});

const off = { status: "off" } as const;

export function fakeConnectionsApi({ connections = {} }: FakeConnectionsOptions) {
  const connectionCalls: Array<{ name: keyof Calls; args: ReadonlyArray<unknown> }> = [];
  const listeners = new Set<(notice: ConnectionsNotice) => void>();
  const record = (name: keyof Calls, args: ReadonlyArray<unknown>) => {
    connectionCalls.push({ name, args });
  };
  const api: ConnectionsZekeApi = {
    getConnections: async (...args) => {
      record("getConnections", args);
      return (await connections.getConnections?.(...args)) ?? off;
    },
    getConnectionSuggestions: async (...args) => {
      record("getConnectionSuggestions", args);
      return (await connections.getConnectionSuggestions?.(...args)) ?? off;
    },
    startConnecting: async (...args) => {
      record("startConnecting", args);
      return (await connections.startConnecting?.(...args)) ?? off;
    },
    openConnectingPage: async (...args) => {
      record("openConnectingPage", args);
      return (await connections.openConnectingPage?.(...args)) ?? off;
    },
    cancelConnecting: async (...args) => {
      record("cancelConnecting", args);
      return (await connections.cancelConnecting?.(...args)) ?? off;
    },
    addLinkedApp: async (...args) => {
      record("addLinkedApp", args);
      return (await connections.addLinkedApp?.(...args)) ?? off;
    },
    setConnectionRule: async (...args) => {
      record("setConnectionRule", args);
      return (await connections.setConnectionRule?.(...args)) ?? off;
    },
    readConnection: async (...args) => {
      record("readConnection", args);
      return (await connections.readConnection?.(...args)) ?? off;
    },
    setConnectionWorkspaces: async (...args) => {
      record("setConnectionWorkspaces", args);
      return (await connections.setConnectionWorkspaces?.(...args)) ?? off;
    },
    setConnectionOnInNewThreads: async (...args) => {
      record("setConnectionOnInNewThreads", args);
      return (await connections.setConnectionOnInNewThreads?.(...args)) ?? off;
    },
    setConnectionStillAsks: async (...args) => {
      record("setConnectionStillAsks", args);
      return (await connections.setConnectionStillAsks?.(...args)) ?? off;
    },
    tryConnectionAgain: async (...args) => {
      record("tryConnectionAgain", args);
      return (await connections.tryConnectionAgain?.(...args)) ?? off;
    },
    disconnectConnection: async (...args) => {
      record("disconnectConnection", args);
      return (await connections.disconnectConnection?.(...args)) ?? off;
    },
    readConnectionActivity: async (...args) => {
      record("readConnectionActivity", args);
      return (await connections.readConnectionActivity?.(...args)) ?? off;
    },
    clearConnectionActivity: async (...args) => {
      record("clearConnectionActivity", args);
      return (await connections.clearConnectionActivity?.(...args)) ?? off;
    },
    getConnectionProjects: async (...args) => {
      record("getConnectionProjects", args);
      return (await connections.getConnectionProjects?.(...args)) ?? off;
    },
    setConnectionProjects: async (...args) => {
      record("setConnectionProjects", args);
      return (await connections.setConnectionProjects?.(...args)) ?? off;
    },
    chooseLocalFolder: async (...args) => {
      record("chooseLocalFolder", args);
      return (await connections.chooseLocalFolder?.(...args)) ?? off;
    },
    findLocalValues: async (...args) => {
      record("findLocalValues", args);
      return (await connections.findLocalValues?.(...args)) ?? off;
    },
    reviewLocalServer: async (...args) => {
      record("reviewLocalServer", args);
      return (await connections.reviewLocalServer?.(...args)) ?? off;
    },
    trustLocalServer: async (...args) => {
      record("trustLocalServer", args);
      return (await connections.trustLocalServer?.(...args)) ?? off;
    },
    readLocalServer: async (...args) => {
      record("readLocalServer", args);
      return (await connections.readLocalServer?.(...args)) ?? off;
    },
    stopLocalServerStart: async (...args) => {
      record("stopLocalServerStart", args);
      return (await connections.stopLocalServerStart?.(...args)) ?? off;
    },
    showLocalScript: async (...args) => {
      record("showLocalScript", args);
      return (await connections.showLocalScript?.(...args)) ?? off;
    },
    reviewAgentSetups: async (...args) => {
      record("reviewAgentSetups", args);
      return (await connections.reviewAgentSetups?.(...args)) ?? off;
    },
    bringInFromAgents: async (...args) => {
      record("bringInFromAgents", args);
      return (await connections.bringInFromAgents?.(...args)) ?? off;
    },
    findOwnCopies: async (...args) => {
      record("findOwnCopies", args);
      return (await connections.findOwnCopies?.(...args)) ?? off;
    },
    showAgentSetup: async (...args) => {
      record("showAgentSetup", args);
      return (await connections.showAgentSetup?.(...args)) ?? off;
    },
    onConnectionsNotice: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    api,
    connectionCalls,
    pushConnectionsNotice: (notice: ConnectionsNotice) => {
      for (const listener of listeners) listener(notice);
    },
  };
}

/** A fingerprint as main makes them: 64 hexadecimal characters. */
export const fingerprintOf = (seed: number): string => seed.toString(16).padStart(64, "0");

export const fakeTool = (
  name: string,
  group: ConnectionToolGroup,
  more: Partial<ConnectionToolEncoded> = {},
): ConnectionToolEncoded => ({
  name,
  title: name.charAt(0).toUpperCase() + name.slice(1).replaceAll("_", " "),
  description: "",
  group,
  state: "known",
  fingerprint: Array.from(name, (letter) => letter.charCodeAt(0).toString(16))
    .join("")
    .padEnd(64, "0")
    .slice(0, 64),
  ...more,
});

export const linearTools: ReadonlyArray<ConnectionToolEncoded> = [
  fakeTool("list_issues", "read"),
  fakeTool("get_issue", "read"),
  fakeTool("list_projects", "read"),
  fakeTool("create_issue", "write"),
  fakeTool("update_issue", "write"),
  fakeTool("add_comment", "write"),
  fakeTool("set_status", "write"),
  fakeTool("assign_issue", "write"),
  fakeTool("delete_comment", "delete"),
];

export const fakeConnection = (more: Partial<ConnectionEncoded> = {}): ConnectionEncoded => ({
  connectionId: "connection-linear",
  appId: "linear",
  name: "Linear",
  server: { _tag: "remote", url: "https://mcp.linear.example/mcp" },
  status: "ready",
  accountLabel: "maya@fernhill.example",
  connectedAt: new Date(Date.now() - 86_400_000).toISOString(),
  lastUsedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  workspaceIds: ["w-fernhill"],
  projectIds: null,
  isOnInNewThreads: true,
  stillAsksInFullAccess: false,
  rules: { groups: { read: "allow", write: "ask", delete: "block" }, tools: {} },
  tools: linearTools,
  endsWithApp: false,
  ...more,
});

const triedApp: DirectoryApp = {
  appId: "linear",
  name: "Linear",
  maker: "Linear",
  url: "https://mcp.linear.example/mcp",
  state: { kind: "ready", checkedIn: "December 2026" },
  source: { urls: ["https://linear.example/docs/mcp"], readOn: "2026-12-31" },
  category: "Plan and write",
  summary: "Find, create and update issues",
  about: "Your agents can find the issue they work on, and keep it up to date as they go.",
  thing: "An issue",
  words: ["bugs", "tickets"],
  topics: { read: "issues, projects and comments" },
  tryAsking: ["“What is left before the launch?”"],
  links: ["linear.example"],
  tools: linearTools.map(({ name, title, group }) => ({ name, title, group })),
};

/** Listed apps that were tried, which no real one has to be. This one can refuse changes. */
export const linearApp: DirectoryApp = {
  ...triedApp,
  readOnlyUrl: "https://mcp.linear.example/mcp/readonly",
  packages: { names: ["@linear/sdk"], says: "works with Linear" },
};

export const boardApp: DirectoryApp = {
  ...triedApp,
  appId: "board",
  name: "Board",
  maker: "Board",
  summary: "Draw on a whiteboard",
  words: [],
  topics: {},
  tools: [{ name: "draw", title: "Draw", group: "write" }],
};

export const overviewOf = (
  connections: ReadonlyArray<ConnectionEncoded>,
  apps: ReadonlyArray<DirectoryApp> = [boardApp, linearApp],
  storage: ConnectionsStorage = connections.some((one) => one.endsWithApp)
    ? "ends_with_app"
    : "kept",
): ConnectionsAnswer<ConnectionsOverview> =>
  answered({
    connections: connections.map(summaryOf),
    apps,
    storage,
  });
