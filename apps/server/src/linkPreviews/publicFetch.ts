import {
  isIpAddressHost,
  isPublicIpAddress,
  publicWebAddress,
} from "@zeke/shared/linkPreviewAddresses";
import { Effect, Schema } from "effect";
import type { HostResolver } from "./dnsOverHttps.ts";

/**
 * The one fetch of a link preview's page or picture: every address it
 * reaches, the first and each redirect's, passes the address rule
 * (`publicWebAddress` in `@zeke/shared/linkPreviewAddresses`), and a host
 * name resolves to public addresses only (`HostResolver`), before it is
 * fetched. Redirects are followed by hand, at most
 * {@link previewRedirects}; no credentials and no cookies (a server fetch sends no referrer). Only
 * a `200` is answered; the caller reads its body under its own bounds and
 * the whole under one time limit.
 *
 * Never log an address.
 */

/** How many redirects a preview's fetch follows. */
export const previewRedirects = 3;

/** The `user-agent` a preview's fetch sends: names the reader, and nothing of who wrote the link. */
export const previewUserAgent = "ZekeLinkPreview/1.0 (+https://work.zeke.so)";

/** An address refused, a name that did not resolve or not to public addresses, too many redirects, or no `200`. */
export class PublicFetchRefused extends Schema.TaggedError<
  PublicFetchRefused,
  { readonly brand: unique symbol }
>()("PublicFetchRefused", {}) {}

/** What a fetch needs: `fetch` and a resolver. */
export interface PublicFetchDeps {
  readonly fetch: typeof globalThis.fetch;
  readonly resolve: HostResolver;
}

/** Whether `url` (already allowed by the rule) leads only to public addresses. */
const leadsToPublic = (resolve: HostResolver, url: string) => {
  const host = new URL(url).hostname;
  if (isIpAddressHost(host)) {
    return Effect.succeed(true);
  }
  return resolve(host).pipe(
    Effect.map((addresses) => addresses.every((address) => isPublicIpAddress(address))),
    Effect.orElseSucceed(() => false),
  );
};

/** Cancels a body the fetch will not read; a failure to cancel changes nothing. */
export const cancelBody = (response: Response) =>
  Effect.tryPromise({
    try: () => response.body?.cancel() ?? Promise.resolve(),
    catch: () => new PublicFetchRefused(),
  }).pipe(Effect.ignore);

/** A redirect's `location`, resolved against the address that answered it; `undefined` when it is no URL. */
const resolvedLocation = (location: string, base: string) => {
  try {
    return new URL(location, base).href;
  } catch {
    return undefined;
  }
};

/** The `200` answer at `address`, after its redirects, with the address it came from. */
export interface PublicAnswer {
  readonly response: Response;
  readonly url: string;
}

/** Fetches `address` under the rules at the top of this file, asking with `accept`. */
export const fetchPublic = (
  deps: PublicFetchDeps,
  address: string,
  accept: string,
): Effect.Effect<PublicAnswer, PublicFetchRefused> =>
  Effect.gen(function* () {
    let current = address;
    for (let hop = 0; hop <= previewRedirects; hop += 1) {
      const url = publicWebAddress(current);
      if (url === undefined || !(yield* leadsToPublic(deps.resolve, url))) {
        return yield* new PublicFetchRefused();
      }
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          deps.fetch(url, {
            method: "GET",
            headers: { accept, "user-agent": previewUserAgent },
            credentials: "omit",
            redirect: "manual",
            signal,
          }),
        catch: () => new PublicFetchRefused(),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        yield* cancelBody(response);
        const next = location === null ? undefined : resolvedLocation(location, url);
        if (next === undefined) {
          return yield* new PublicFetchRefused();
        }
        current = next;
        continue;
      }
      if (response.status !== 200) {
        yield* cancelBody(response);
        return yield* new PublicFetchRefused();
      }
      return { response, url };
    }
    return yield* new PublicFetchRefused();
  });
