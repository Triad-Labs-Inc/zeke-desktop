import { type ConnectionStatus, type ConnectionToolState, ConnectionView } from "@zeke/shared";
import { Schema } from "effect";
import type { DirectoryApp } from "../../connectionDirectory/directoryApp.ts";
import type { ConnectionEncoded, OtherReviewedTool, SeenTool } from "../../connectionsIpc.ts";
import type { Connection, ConnectionCatalogTool } from "./ConnectionStore.ts";
import { canAgentsTake, fingerprintOfTool } from "./connectionTools.ts";
import type { RemoteTool } from "./remote/remoteCalls.ts";

/** How Zeke stores and shows what an app offers. */

export type Directory = ReadonlyArray<DirectoryApp>;

/**
 * Every tool's group comes from its MCP server annotations (with MCP safe defaults:
 * omitted `readOnlyHint` is `false`, omitted `destructiveHint` is `true`).
 */
export const catalogOf = (tools: ReadonlyArray<RemoteTool>): ReadonlyArray<ConnectionCatalogTool> =>
  tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it came as JSON, and the store checks it with every save
    inputSchema: tool.inputSchema as ConnectionCatalogTool["inputSchema"],
    group: tool.group,
    fingerprint: fingerprintOfTool(tool),
  }));

/** Marks every tool currently offered by a newly connected app as accepted. */
export const acceptedToolsOf = (
  catalog: ReadonlyArray<ConnectionCatalogTool>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(catalog.map(({ name, fingerprint }) => [name, fingerprint]));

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

export type DesktopConnectionView = ConnectionView & {
  readonly otherReviewedTools?: ReadonlyArray<OtherReviewedTool>;
};

const encodeBaseView = Schema.encodeSync(ConnectionView);

/** Encodes a desktop connection view for IPC, keeping window-only `otherReviewedTools` off the shared schema. */
export const encodeConnectionView = ({
  otherReviewedTools,
  ...view
}: DesktopConnectionView): ConnectionEncoded => ({
  ...encodeBaseView(view),
  ...(otherReviewedTools !== undefined && otherReviewedTools.length > 0
    ? { otherReviewedTools }
    : {}),
});

export const viewOf = (
  connection: Connection,
  now: {
    readonly status: ConnectionStatus;
    readonly lastUsedAt: string | null;
    readonly projectIds: ReadonlyArray<string> | null;
    readonly endsWithApp: boolean;
    readonly otherReviewedTools?: ReadonlyArray<OtherReviewedTool>;
  },
): DesktopConnectionView => {
  const { otherReviewedTools, ...rest } = now;
  return {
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
    ...(otherReviewedTools !== undefined && otherReviewedTools.length > 0
      ? { otherReviewedTools }
      : {}),
    ...rest,
  };
};
