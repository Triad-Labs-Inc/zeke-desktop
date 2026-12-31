/**
 * Facts about apps' own servers, each from the app's public documentation or
 * from what its server says to anyone who asks.
 */
export interface RemoteAppNotes {
  readonly appId: string;
  readonly name: string;
  readonly serverUrl: string;
  readonly documentationUrl: string;
}

/**
 * The address has no path: `/mcp` answers 404. The sign-in is at
 * login.paper.design, lets any app register, always names itself in its answer
 * (`iss`), and names no scope of its own, so `offline_access` alone is asked for.
 */
export const paper: RemoteAppNotes = {
  appId: "paper",
  name: "Paper",
  serverUrl: "https://mcp.paper.design",
  documentationUrl: "https://paper.design/docs/mcp",
};
