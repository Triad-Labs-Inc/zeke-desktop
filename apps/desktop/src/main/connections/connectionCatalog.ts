import type { ConnectionStatus, ConnectionToolState, ConnectionView } from "@zeke/shared";
import type { DirectoryApp } from "../../connectionDirectory/directoryApp.ts";
import type { SeenTool } from "../../connectionsIpc.ts";
import type { Connection, ConnectionCatalogTool } from "./ConnectionStore.ts";
import { canAgentsTake, fingerprintOfTool } from "./connectionTools.ts";
import type { RemoteTool } from "./remote/remoteCalls.ts";

/** How Zeke sorts and shows what an app offers. */

export type Directory = ReadonlyArray<DirectoryApp>;

const sortedToolsOf = (directory: Directory, appId: string | null) =>
  new Map(
    directory.find((app) => app.appId === appId)?.tools.map((tool) => [tool.name, tool] as const),
  );

/**
 * The groups come from Zeke's directory alone. A tool of a listed app that isn't in there may do
 * anything, so it goes by the strictest rules. An app that isn't listed asks for everything, and
 * its tools are none that Zeke would send again by itself.
 */
export const catalogOf = (
  directory: Directory,
  appId: string | null,
  tools: ReadonlyArray<RemoteTool>,
): ReadonlyArray<ConnectionCatalogTool> => {
  const sorted = sortedToolsOf(directory, appId);
  return tools.map((tool) => {
    const known = sorted.get(tool.name);
    return {
      name: tool.name,
      title: known?.title ?? tool.title,
      description: tool.description,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it came as JSON, and the store checks it with every save
      inputSchema: tool.inputSchema as ConnectionCatalogTool["inputSchema"],
      group: known?.group ?? (appId === null ? "write" : "delete"),
      fingerprint: fingerprintOfTool(tool),
    };
  });
};

/** The tools that count as looked at when a listed app is connected: those Zeke has sorted. */
export const acceptedByDirectory = (
  directory: Directory,
  appId: string,
  catalog: ReadonlyArray<ConnectionCatalogTool>,
): Readonly<Record<string, string>> => {
  const sorted = sortedToolsOf(directory, appId);
  return Object.fromEntries(
    catalog.flatMap(({ name, fingerprint }) => (sorted.has(name) ? [[name, fingerprint]] : [])),
  );
};

type Accepted = Pick<Connection, "acceptedTools"> & {
  readonly otherAccepted?: Connection["otherAccepted"] | undefined;
};

/** Every version of a tool that the person has seen, the newest first. */
export const acceptedVersions = (
  { acceptedTools, otherAccepted = {} }: Accepted,
  name: string,
): ReadonlyArray<string> =>
  [acceptedTools, otherAccepted].flatMap((of) => (Object.hasOwn(of, name) ? (of[name] ?? []) : []));

export const stateOf = (
  { name, fingerprint }: SeenTool,
  { acceptedTools, otherAccepted }: Accepted,
): ConnectionToolState =>
  !Object.hasOwn(acceptedTools, name)
    ? "new"
    : acceptedVersions({ acceptedTools, otherAccepted }, name).includes(fingerprint)
      ? "known"
      : "changed";

export const toolViewOf = (
  { name, title, description, inputSchema, group, fingerprint }: ConnectionCatalogTool,
  accepted: Accepted,
): ConnectionView["tools"][number] => ({
  name,
  title,
  description,
  group,
  fingerprint,
  state: stateOf({ name, fingerprint }, accepted),
  ...(canAgentsTake({ name, description, inputSchema }) ? {} : { isUnusable: true as const }),
});

export const viewOf = (
  connection: Connection,
  now: {
    readonly status: ConnectionStatus;
    readonly lastUsedAt: string | null;
    readonly projectIds: ReadonlyArray<string> | null;
    readonly endsWithApp: boolean;
  },
): ConnectionView => ({
  connectionId: connection.connectionId,
  appId: connection.appId,
  name: connection.name,
  server: connection.server,
  accountLabel: connection.accountLabel,
  connectedAt: connection.connectedAt,
  workspaceIds: connection.workspaceIds,
  isOnInNewThreads: connection.isOnInNewThreads,
  stillAsksInFullAccess: connection.stillAsksInFullAccess,
  rules: connection.rules,
  tools: connection.catalog.map((tool) => toolViewOf(tool, connection)),
  ...now,
});
