import { isIpAddressHost, publicWebAddress } from "@zeke/shared/linkPreviewAddresses";
import { Duration, Effect, Option } from "effect";
import { readAtMost } from "../files/fileBodies.ts";
import { isPublicAddress, type PublicFetchDeps } from "../linkPreviews/publicFetch.ts";
import { followRedirects, type OtherSiteRefused } from "../otherSiteFetch.ts";
import { type ClientMetadata, clientMetadata, readClientMetadata } from "./clientMetadata.ts";
import { knownApps } from "./knownApps.ts";

/**
 * The document an app publishes about itself, at the address it uses as its
 * client id. A known app's comes from our own list, with no request at all;
 * any other is fetched from wherever a stranger's sign-in request says, so
 * under the rules of link previews (`linkPreviews/publicFetch.ts`), and
 * stricter: https, a host name, no redirect.
 *
 * What it returns goes to Better Auth, which keeps it in memory for an hour
 * and in `oauth_clients`: only what `readClientMetadata` keeps, and none of
 * the site's own cache headers, so a site cannot make us ask each time.
 */

const documentMaxBytes = 5 * 1024;

/** Under Better Auth's own five seconds, so a slow site is told from a refused one. */
const documentTimeout = Duration.seconds(4);

/**
 * How many documents one Worker instance fetches a minute and at once, from
 * everywhere and from one site, so a slow site cannot hold up the others.
 */
const limits = { perMinute: 60, atOnce: 8, perMinuteOfSite: 10, atOnceOfSite: 2 };

const documentHeaders = { "user-agent": "Zeke/1.0 (+https://work.zeke.so)" };

const jsonType = /^application\/(?:[a-z0-9.-]+\+)?json\s*(?:;|$)/i;

const documentAnswer = (clientId: string, metadata: ClientMetadata) =>
  Response.json({ client_id: clientId, ...metadata });

/** Better Auth serves the row it has, for up to a day, on a 503, and refuses new sign-ins on a 403. */
const unavailable = () => new Response(null, { status: 503 });
const refused = () => new Response(null, { status: 403 });

/**
 * Whether a client id is an address a document may be at. One spelling
 * only, since each other one would be another app to Better Auth: as `URL`
 * writes it, with no port, query, fragment, sign-in or trailing dot.
 */
export const isDocumentAddress = (address: string): boolean => {
  if (publicWebAddress(address) !== address || !/^https:[^?#]+$/.test(address)) {
    return false;
  }
  const { hostname, pathname } = new URL(address);
  return !isIpAddressHost(hostname) && !hostname.endsWith(".") && pathname !== "/";
};

/** Whether a site that failed may be better soon: anything but its own "no" to the address. */
const mayPass = ({ reason, status }: OtherSiteRefused) =>
  reason === "rate-limited" ||
  (reason === "failed" &&
    (status === undefined || status === 408 || status < 400 || status >= 500));

const parseJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

const fetchDocument = (deps: PublicFetchDeps, clientId: string) => {
  // `isPublicAddress` answers a name that did not resolve like a private one.
  let unresolved = false;
  let brokeOff = false;
  const isAllowed = isPublicAddress({
    ownHost: deps.ownHost,
    resolve: (host) =>
      Effect.tapError(deps.resolve(host), () =>
        Effect.sync(() => {
          unresolved = true;
        }),
      ),
  });
  return followRedirects(deps.fetch, clientId, {
    isAllowed,
    redirects: 0,
    accept: "application/json",
    headers: documentHeaders,
    maxBytes: documentMaxBytes,
  }).pipe(
    Effect.flatMap(({ response }) =>
      response.body === null || !jsonType.test(response.headers.get("content-type") ?? "")
        ? Effect.promise(() => response.body?.cancel() ?? Promise.resolve()).pipe(
            Effect.as(refused()),
          )
        : readAtMost(response.body, documentMaxBytes, () => {
            brokeOff = true;
          }).pipe(
            Effect.map((read) => {
              if (brokeOff) {
                return unavailable();
              }
              const said = Option.isSome(read) ? parseJson(read.value) : undefined;
              const metadata = readClientMetadata(said);
              // The document must name its own address, or anyone's could be passed off as it.
              return "error" in metadata || Reflect.get(Object(said), "client_id") !== clientId
                ? refused()
                : documentAnswer(clientId, metadata);
            }),
          ),
    ),
    Effect.catchTag("OtherSiteRefused", (refusal) =>
      Effect.succeed(unresolved || mayPass(refusal) ? unavailable() : refused()),
    ),
    Effect.timeoutOrElse({
      duration: documentTimeout,
      orElse: () => Effect.succeed(unavailable()),
    }),
  );
};

/** Gives Better Auth the document at a client id; one per Worker instance, for its limits. */
export const makeClientDocuments = (deps: PublicFetchDeps) => {
  let windowStart = 0;
  let started = 0;
  let running = 0;
  const startedOf = new Map<string, number>();
  const runningOf = new Map<string, number>();
  return async (clientId: string, signal?: AbortSignal | null): Promise<Response> => {
    const known = knownApps.get(clientId);
    if (known !== undefined) {
      return documentAnswer(clientId, clientMetadata(known.name, known.redirectUris));
    }
    if (!isDocumentAddress(clientId)) {
      return refused();
    }
    const site = new URL(clientId).hostname;
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      started = 0;
      startedOf.clear();
    }
    const siteStarted = startedOf.get(site) ?? 0;
    const siteRunning = runningOf.get(site) ?? 0;
    if (
      started >= limits.perMinute ||
      running >= limits.atOnce ||
      siteStarted >= limits.perMinuteOfSite ||
      siteRunning >= limits.atOnceOfSite
    ) {
      return unavailable();
    }
    started += 1;
    running += 1;
    startedOf.set(site, siteStarted + 1);
    runningOf.set(site, siteRunning + 1);
    try {
      return await Effect.runPromise(
        fetchDocument(deps, clientId),
        signal === undefined || signal === null ? {} : { signal },
      );
    } finally {
      running -= 1;
      const left = (runningOf.get(site) ?? 1) - 1;
      if (left === 0) {
        runningOf.delete(site);
      } else {
        runningOf.set(site, left);
      }
    }
  };
};
