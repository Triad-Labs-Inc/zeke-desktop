import { BetterAuth, type Database as AuthDatabase } from "@alchemy.run/better-auth";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { Effect, type Layer, type Redacted } from "effect";
import { sharedBetterAuthOptions } from "../betterAuth.ts";
import { agentsApprovePath, agentsSignInPath, mcpResourceOf } from "./agentAddresses.ts";
import { allAgentScopes, baseAgentScopes } from "./agentScopes.ts";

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

const unlimited = 1_000_000;

export const makeAgentsBetterAuth = (
  database: Layer.Layer<AuthDatabase>,
  options: {
    readonly secret: Redacted.Redacted;
    readonly publicOrigin: string;
    /** The document at a client id (`clientDocuments.ts`). */
    readonly clientDocument: (clientId: string, signal?: AbortSignal | null) => Promise<Response>;
  },
) => {
  const resource = mcpResourceOf(options.publicOrigin);
  return BetterAuth({
    ...sharedBetterAuthOptions(options.secret, options.publicOrigin),
    logger: { log: logAgentsBetterAuth },
    plugins: [
      mcp({
        resource,
        loginPage: agentsSignInPath,
        consentPage: agentsApprovePath,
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
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: (address, init) =>
          options.clientDocument(
            typeof address === "string"
              ? address
              : address instanceof URL
                ? address.href
                : address.url,
            init?.signal,
          ),
        // An app keeps working for a day while its site is down.
        metadataStaleIfError: 24 * 60 * 60,
        // These also count known apps, which cost no fetch, so strangers
        // could use them up; `clientDocuments.ts` limits real fetches.
        metadataFetchPolicy: {
          maximumConcurrentFetches: unlimited,
          maximumConcurrentFetchesPerOrigin: unlimited,
          maximumFetchesPerMinute: unlimited,
          maximumFetchesPerOriginPerMinute: unlimited,
        },
      }),
    ],
  }).pipe(Effect.provide(database));
};
