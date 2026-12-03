import {
  isIpAddressHost,
  isPublicIpAddress,
  isUnderHost,
  publicWebAddress,
} from "@zeke/shared/linkPreviewAddresses";
import { Effect } from "effect";
import { followRedirects, type OtherSiteAnswer, type OtherSiteRefused } from "../otherSiteFetch.ts";
import type { HostResolver } from "./dnsOverHttps.ts";

/**
 * The fetch of a link preview's page or picture, on the one loop every
 * fetch of another site goes through (`followRedirects` in
 * `otherSiteFetch.ts`): every address it reaches, the first and each
 * redirect's, passes the address rule (`publicWebAddress` in
 * `@zeke/shared/linkPreviewAddresses`, which refuses Zeke's own zone),
 * its host is not the server's own public origin's or a name under it,
 * and a host name resolves to public addresses only, every one of them
 * (`HostResolver`), before it is fetched. So a link, a redirect or a
 * page's picture can never make the server fetch its own addresses,
 * whose answers (and Cloudflare's cache, shared with fetches of the same
 * zone) are not for whoever wrote the link. Redirects are
 * followed by hand, at most {@link previewRedirects}; no credentials and
 * no cookies (a server fetch sends no referrer). Only a `200` is answered;
 * the caller reads its body under its own bounds and the whole under one
 * time limit.
 *
 * Never log an address.
 */

/** How many redirects a preview's fetch follows. */
export const previewRedirects = 3;

/** The `user-agent` a preview's fetch sends: names the reader, and nothing of who wrote the link. */
export const previewUserAgent = "ZekeLinkPreview/1.0 (+https://work.zeke.so)";

/** What a fetch needs: `fetch`, a resolver, and the host of the server's own public origin. */
export interface PublicFetchDeps {
  readonly fetch: typeof globalThis.fetch;
  readonly resolve: HostResolver;
  /** The public origin's host (`publicOrigin.ts`): it and every name under it are refused. */
  readonly ownHost: string;
}

/**
 * Whether `address` may be fetched for a preview: the address rule allows
 * it, its host is not `ownHost` or under it, and its host is an address
 * the rule allows or a name that resolves to such addresses only (one
 * private address among public ones refuses it).
 */
export const isPublicAddress =
  (deps: Pick<PublicFetchDeps, "resolve" | "ownHost">) =>
  (address: string): Effect.Effect<boolean> => {
    const { resolve, ownHost } = deps;
    const url = publicWebAddress(address);
    if (url === undefined) {
      return Effect.succeed(false);
    }
    const host = new URL(url).hostname;
    if (isUnderHost(host, ownHost)) {
      return Effect.succeed(false);
    }
    if (isIpAddressHost(host)) {
      return Effect.succeed(true);
    }
    return resolve(host).pipe(
      Effect.map((addresses) => addresses.every((found) => isPublicIpAddress(found))),
      Effect.orElseSucceed(() => false),
    );
  };

/** The headers every preview fetch sends besides `accept`. */
export const previewHeaders = { "user-agent": previewUserAgent };

/** Fetches `address` under the rules at the top of this file, asking with `accept`. */
export const fetchPublic = (
  deps: PublicFetchDeps,
  address: string,
  accept: string,
): Effect.Effect<OtherSiteAnswer, OtherSiteRefused> =>
  followRedirects(deps.fetch, address, {
    isAllowed: isPublicAddress(deps),
    redirects: previewRedirects,
    accept,
    headers: previewHeaders,
  });
