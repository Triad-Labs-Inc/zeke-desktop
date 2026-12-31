import { createCimdClientDiscovery } from "@better-auth/cimd";
import type { ClientDiscovery } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { isDocumentAddress } from "./clientDocuments.ts";
import { knownApps } from "./knownApps.ts";

/**
 * How Better Auth finds an app whose client id is the address of its
 * document: its own reader of such documents, twice, behind one gate.
 *
 * Its reader remembers at most a thousand sites a minute and then refuses
 * every other, known or not, before it asks us for anything. So the known
 * apps have a reader of their own, which strangers' addresses never reach.
 */

/**
 * On the requests built in `connectedAgentsService.ts`, never copied from
 * one that came: whom a new app is counted against. Without it no app is
 * added, so only a sign-in request can add one.
 */
export const newAppFromHeader = "x-zeke-new-app-from";

export interface ClientDiscoveryOptions {
  /** The document at a client id (`clientDocuments.ts`). */
  readonly clientDocument: (clientId: string, signal?: AbortSignal | null) => Promise<Response>;
  /** Whether a network address may add an app now, by registering or by a new document. */
  readonly allowsNewApp: (address: string) => Promise<boolean>;
}

const unlimited = 1_000_000;

const makeReader = (clientDocument: ClientDiscoveryOptions["clientDocument"]) =>
  createCimdClientDiscovery({
    metadataProfile: "mcp-2026-07-28",
    fetchClientMetadataResource: (address, init) =>
      clientDocument(
        typeof address === "string" ? address : address instanceof URL ? address.href : address.url,
        init?.signal,
      ),
    // An app keeps working for a day while its site is down.
    metadataStaleIfError: 24 * 60 * 60,
    // `clientDocuments.ts` limits the real fetches.
    metadataFetchPolicy: {
      maximumConcurrentFetches: unlimited,
      maximumConcurrentFetchesPerOrigin: unlimited,
      maximumFetchesPerMinute: unlimited,
      maximumFetchesPerOriginPerMinute: unlimited,
    },
  });

export const makeClientDiscovery = (options: ClientDiscoveryOptions): ClientDiscovery => {
  const known = makeReader(options.clientDocument);
  const published = makeReader(options.clientDocument);
  return {
    ...published,
    matches: isDocumentAddress,
    resolve: async (context, clientId, existing) => {
      if (knownApps.has(clientId)) {
        return known.resolve(context, clientId, existing);
      }
      if (existing === null) {
        const from = context.headers?.get(newAppFromHeader) ?? null;
        if (from === null) {
          return null;
        }
        if (!(await options.allowsNewApp(from))) {
          throw new APIError("TOO_MANY_REQUESTS", { error: "temporarily_unavailable" });
        }
      }
      return published.resolve(context, clientId, existing);
    },
  };
};
