/**
 * What an app may ask for. The scopes only choose which page a person sees:
 * what a connection may do is what they saved on it, read on every call.
 */
export const agentScopes = {
  read: "read",
  send: "messages:send",
  edit: "spaces:edit",
  /** Staying connected: without it an app would get no refresh token. */
  stay: "offline_access",
} as const;

export const allAgentScopes = Object.values(agentScopes);

/**
 * The only scopes the discovery documents name. Apps ask for all they find
 * there, so a request that names another one is an app asking for more, and
 * a first sign-in never is.
 */
export const baseAgentScopes: ReadonlyArray<string> = [agentScopes.read, agentScopes.stay];

/**
 * The scopes a request asks for: those we know, always with the base ones.
 * The rest is dropped, as OAuth allows, because some apps add `openid` or
 * scopes of their own to every request.
 */
export const requestedAgentScopes = (scope: string | null): ReadonlyArray<string> => {
  const asked = new Set((scope ?? "").split(" "));
  return allAgentScopes.filter((known) => baseAgentScopes.includes(known) || asked.has(known));
};
