import {
  type ConnectionAccessRule,
  connectionRuleOf,
  type ConnectionToolGroup,
} from "@zeke/shared/connectionRules";
import type { ConnectionEncoded, ConnectionSummary, GroupAccess } from "./connectionsIpc.ts";

/**
 * What a group's tools are set to, as main sums it up for the list and the
 * window shows it. A tool that waits to be looked at is blocked whatever its
 * group says, so it does not count.
 */
export const groupAccessOf = (
  { rules, tools }: Pick<ConnectionEncoded, "rules" | "tools">,
  group: ConnectionToolGroup,
): GroupAccess => {
  let found: ConnectionAccessRule | undefined;
  for (const tool of tools) {
    if (tool.group !== group || tool.state !== "known") {
      continue;
    }
    const rule = connectionRuleOf(rules, tool);
    if (found !== undefined && found !== rule) {
      return "mixed";
    }
    found = rule;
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
  status: connection.status,
  accountLabel: connection.accountLabel,
  lastUsedAt: connection.lastUsedAt,
  endsWithApp: connection.endsWithApp,
  access: {
    read: groupAccessOf(connection, "read"),
    write: groupAccessOf(connection, "write"),
    delete: groupAccessOf(connection, "delete"),
  },
  waitingTools: connection.tools.filter((tool) => tool.state !== "known").length,
  changedTools: connection.tools.filter((tool) => tool.state === "changed").length,
});
