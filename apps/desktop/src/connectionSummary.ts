import {
  type ConnectionAccessRule,
  connectionRuleOf,
  type ConnectionToolGroup,
} from "@zeke/shared/connectionRules";
import type {
  ConnectionEncoded,
  ConnectionSummary,
  ConnectionToolEncoded,
  GroupAccess,
} from "./connectionsIpc.ts";

/** Whether the person has to look at it. One that no agent can use asks for no choice. */
export const isWaitingTool = ({ state, isUnusable }: ConnectionToolEncoded): boolean =>
  state !== "known" && isUnusable !== true;

/**
 * What a group's tools are set to, as main sums it up for the list and the
 * window shows it. A tool that waits to be looked at is blocked whatever its
 * group says, so it does not count, and neither does one that no agent can use.
 */
export const groupAccessOf = (
  {
    rules,
    tools,
    otherReviewedTools,
  }: Pick<ConnectionEncoded, "rules" | "tools" | "otherReviewedTools">,
  group: ConnectionToolGroup,
): GroupAccess => {
  let found: ConnectionAccessRule | undefined;
  const check = (tool: { readonly name: string; readonly group: ConnectionToolGroup }) => {
    const rule = connectionRuleOf(rules, tool);
    if (found !== undefined && found !== rule) {
      return true;
    }
    found = rule;
    return false;
  };
  for (const tool of tools) {
    if (tool.group !== group || tool.state !== "known" || tool.isUnusable === true) {
      continue;
    }
    if (check(tool)) return "mixed";
  }
  for (const tool of otherReviewedTools ?? []) {
    if (tool.group !== group) continue;
    if (check(tool)) return "mixed";
  }
  return found ?? "none";
};

const hostOf = ({ appId, server }: ConnectionEncoded): string | null =>
  appId === null && server["_tag"] === "remote" ? new URL(server.url).host : null;

export const summaryOf = (connection: ConnectionEncoded): ConnectionSummary => ({
  connectionId: connection.connectionId,
  appId: connection.appId,
  name: connection.name,
  host: hostOf(connection),
  isLocal: connection.server["_tag"] === "local",
  status: connection.status,
  accountLabel: connection.accountLabel,
  lastUsedAt: connection.lastUsedAt,
  endsWithApp: connection.endsWithApp,
  access: {
    read: groupAccessOf(connection, "read"),
    write: groupAccessOf(connection, "write"),
    delete: groupAccessOf(connection, "delete"),
  },
  waitingTools: connection.tools.filter(isWaitingTool).length,
  stillAsksInFullAccess: connection.stillAsksInFullAccess,
  workspaceIds: connection.workspaceIds,
  changedTools: connection.tools.filter((tool) => isWaitingTool(tool) && tool.state === "changed")
    .length,
});
