import { BetterAuth, type Database as AuthDatabase } from "@alchemy.run/better-auth";
import { mcp } from "@better-auth/mcp";
import { extendOAuthProvider } from "@better-auth/oauth-provider";
import { Effect, type Layer, type Redacted } from "effect";
import { sharedBetterAuthOptions } from "../betterAuth.ts";
import { agentsApprovePath, agentsSignInPath, mcpResourceOf } from "./agentAddresses.ts";
import { allAgentScopes, baseAgentScopes } from "./agentScopes.ts";
import { type ClientDiscoveryOptions, makeClientDiscovery } from "./clientDiscovery.ts";

/**
 * Better Auth for connected agents: the OAuth server that apps sign in to.
 * A second instance beside the ordinary one (`betterAuth.ts`), over the same
 * secret and tables, so it reads the same browser session, while the
 * ordinary one never loads these plugins. Import this module only through
 * `connectedAgentsService.ts`, which loads it on the first request that
 * needs it and decides which of its routes are served.
 */

/**
 * The plugins' lines name apps' addresses and can carry query values, so
 * none is logged: only that something went wrong.
 */
const logAgentsBetterAuth = (level: string) => {
  if (level === "error" || level === "warn") {
    console.warn(
      `Better Auth for connected agents reported: ${level}. Its details are not logged.`,
    );
  }
};

export const makeAgentsBetterAuth = (
  database: Layer.Layer<AuthDatabase>,
  options: ClientDiscoveryOptions & {
    readonly secret: Redacted.Redacted;
    readonly publicOrigin: string;
    /** The connection the person approved with this very call, if any. */
    readonly approvedConnection: () => string | undefined;
  },
) => {
  const resource = mcpResourceOf(options.publicOrigin);
  // One object: `init` runs again with each request, and adds it once.
  const extension = { clientDiscovery: makeClientDiscovery(options) };
  return BetterAuth({
    ...sharedBetterAuthOptions(options.secret, options.publicOrigin),
    logger: { log: logAgentsBetterAuth },
    plugins: [
      mcp({
        resource,
        loginPage: agentsSignInPath,
        consentPage: agentsApprovePath,
        // Never shown: configured because only this gives a code, and every
        // token after it, the id of the connection it is for.
        postLogin: {
          page: agentsApprovePath,
          shouldRedirect: () => false,
          consentReferenceId: () => {
            const connectionId = options.approvedConnection();
            if (connectionId === undefined) {
              throw new Error("An app was approved without a connection.");
            }
            return connectionId;
          },
        },
        scopes: allAgentScopes,
        advertisedMetadata: { scopes_supported: [...baseAgentScopes] },
        grantTypes: ["authorization_code", "refresh_token"],
        // Access tokens are random and looked up by their hash, never signed
        // statements, so ending a connection ends them at once.
        disableJwtPlugin: true,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Written once per Worker instance, not looked up on every request.
        resourceSeedScope: "process",
        cachedResources: new Set([resource]),
        // Cloudflare counts instead (`Server.ts`): these count per Worker
        // instance, and are too low for the many people behind one address.
        rateLimit: { authorize: false, token: false, register: false, revoke: false },
      }),
      {
        id: "zeke-client-discovery",
        init: (context) => {
          extendOAuthProvider(context, extension);
        },
      },
    ],
  }).pipe(Effect.provide(database));
};
