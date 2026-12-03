import {
  isIpAddressHost,
  isPublicIpAddress,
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
 * `@zeke/shared/linkPreviewAddresses`), and a host name resolves to public
 * addresses only (`HostResolver`), before it is fetched. Redirects are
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

/** What a fetch needs: `fetch` and a resolver. */
export interface PublicFetchDeps {
  readonly fetch: typeof globalThis.fetch;
  readonly resolve: HostResolver;
}

/**
 * Whether `address` may be fetched for a preview: the address rule allows
 * it, and its host is an address the rule allows or a name that resolves
 * to such addresses only.
 */
export const isPublicAddress =
  (resolve: HostResolver) =>
  (address: string): Effect.Effect<boolean> => {
    const url = publicWebAddress(address);
    if (url === undefined) {
      return Effect.succeed(false);
    }
    const host = new URL(url).hostname;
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
    isAllowed: isPublicAddress(deps.resolve),
    redirects: previewRedirects,
    accept,
    headers: previewHeaders,
  });
