import type { ConnectionsScope } from "./useConnections.ts";

/**
 * The connection whose page Settings › Connections opens at next, asked for from Studio. Kept
 * here because the section loads on its own, after Settings has opened. If it never does, the
 * page must not open later in another account or workspace.
 */
let wanted: { readonly scope: ConnectionsScope; readonly connectionId: string } | null = null;

export const wantConnectionPage = (scope: ConnectionsScope, connectionId: string): void => {
  wanted = { scope, connectionId };
};

export const wantedConnectionPage = ({
  accountId,
  workspaceId,
}: ConnectionsScope): string | null =>
  wanted?.scope.accountId === accountId && wanted.scope.workspaceId === workspaceId
    ? wanted.connectionId
    : null;

export const forgetWantedConnectionPage = (): void => {
  wanted = null;
};
