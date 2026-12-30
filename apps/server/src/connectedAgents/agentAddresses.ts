import { authBasePath } from "../Auth.ts";
import { agentScopes, baseAgentScopes } from "./agentScopes.ts";

/** The addresses of connected agents and the two public documents that name them. */

/** The MCP server's path: `<publicOrigin>/mcp` is what every token is for. */
export const mcpPath = "/mcp";

/** The page a signed-out person gets, with the signed request in its query. */
export const agentsSignInPath = "/connect/sign-in";

/** The page where a signed-in person approves an app, with the signed request in its query. */
export const agentsApprovePath = "/connect/approve";

export const agentsAuthPaths = {
  authorize: `${authBasePath}/oauth2/authorize`,
  token: `${authBasePath}/oauth2/token`,
  register: `${authBasePath}/oauth2/register`,
  revoke: `${authBasePath}/oauth2/revoke`,
} as const;

/** What the tokens are for, exactly as apps name it (RFC 8707). */
export const mcpResourceOf = (publicOrigin: string) => `${publicOrigin}${mcpPath}`;

/**
 * Where the authorization server's document is read: the address its issuer
 * gives (RFC 8414), and those older apps guess from the MCP server's own.
 */
export const authorizationServerDocumentPaths: ReadonlySet<string> = new Set([
  `/.well-known/oauth-authorization-server${authBasePath}`,
  "/.well-known/oauth-authorization-server",
  `/.well-known/oauth-authorization-server${mcpPath}`,
  `${authBasePath}/.well-known/oauth-authorization-server`,
]);

/** Where the MCP server's document is read (RFC 9728), with its path and without. */
export const protectedResourceDocumentPaths: ReadonlySet<string> = new Set([
  `/.well-known/oauth-protected-resource${mcpPath}`,
  "/.well-known/oauth-protected-resource",
]);

/**
 * The authorization server's document. Written here in place of Better
 * Auth's own, which also names endpoints this server does not serve and
 * ways to sign in that no app may use. `issuer` must stay what Better Auth
 * puts in the `iss` of its answers; a test compares the two documents.
 */
export const authorizationServerDocument = (publicOrigin: string) => ({
  issuer: `${publicOrigin}${authBasePath}`,
  authorization_endpoint: `${publicOrigin}${agentsAuthPaths.authorize}`,
  token_endpoint: `${publicOrigin}${agentsAuthPaths.token}`,
  registration_endpoint: `${publicOrigin}${agentsAuthPaths.register}`,
  revocation_endpoint: `${publicOrigin}${agentsAuthPaths.revoke}`,
  scopes_supported: baseAgentScopes,
  response_types_supported: ["code"],
  response_modes_supported: ["query"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  token_endpoint_auth_methods_supported: ["none"],
  revocation_endpoint_auth_methods_supported: ["none"],
  code_challenge_methods_supported: ["S256"],
  // ChatGPT uses its one fixed identity only with this.
  authorization_response_iss_parameter_supported: true,
  client_id_metadata_document_supported: true,
});

/** The MCP server's document. */
export const protectedResourceDocument = (publicOrigin: string) => ({
  resource: mcpResourceOf(publicOrigin),
  resource_name: "Zeke",
  authorization_servers: [`${publicOrigin}${authBasePath}`],
  scopes_supported: [agentScopes.read],
  bearer_methods_supported: ["header"],
});
