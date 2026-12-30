import { isIpAddressHost } from "@zeke/shared/linkPreviewAddresses";
import { Duration, Effect, Option } from "effect";
import { readAtMost } from "../files/fileBodies.ts";
import { isPublicAddress, type PublicFetchDeps } from "../linkPreviews/publicFetch.ts";
import { followRedirects } from "../otherSiteFetch.ts";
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

/** How many documents one Worker instance fetches a minute, and at once. */
const fetchesPerMinute = 60;
const fetchesAtOnce = 8;

const documentHeaders = { "user-agent": "Zeke/1.0 (+https://work.zeke.so)" };

const jsonType = /^application\/(?:[a-z0-9.-]+\+)?json\s*(?:;|$)/i;

const documentAnswer = (clientId: string, metadata: ClientMetadata) =>
  Response.json({ client_id: clientId, ...metadata });

/** Better Auth serves the row it has, for up to a day, on a 503, and refuses the app on a 403. */
const unavailable = () => new Response(null, { status: 503 });
const refused = () => new Response(null, { status: 403 });

const isDocumentAddress = (address: string) =>
  address.startsWith("https://") &&
  URL.canParse(address) &&
  !isIpAddressHost(new URL(address).hostname);

const parseJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

const fetchDocument = (deps: PublicFetchDeps, clientId: string) =>
  followRedirects(deps.fetch, clientId, {
    isAllowed: (address) =>
      isDocumentAddress(address) ? isPublicAddress(deps)(address) : Effect.succeed(false),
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
        : readAtMost(response.body, documentMaxBytes).pipe(
            Effect.map((read) => {
              const said = Option.isSome(read) ? parseJson(read.value) : undefined;
              const metadata = readClientMetadata(said);
              // The document must name its own address, or anyone's could be passed off as it.
              return "error" in metadata || Reflect.get(Object(said), "client_id") !== clientId
                ? refused()
                : documentAnswer(clientId, metadata);
            }),
          ),
    ),
    Effect.catchTag("OtherSiteRefused", ({ reason }) =>
      Effect.succeed(reason === "failed" || reason === "rate-limited" ? unavailable() : refused()),
    ),
    Effect.timeoutOrElse({
      duration: documentTimeout,
      orElse: () => Effect.succeed(unavailable()),
    }),
  );

/** Gives Better Auth the document at a client id; one per Worker instance, for its limits. */
export const makeClientDocuments = (deps: PublicFetchDeps) => {
  let windowStart = 0;
  let started = 0;
  let running = 0;
  return async (clientId: string, signal?: AbortSignal | null): Promise<Response> => {
    const known = knownApps.get(clientId);
    if (known !== undefined) {
      return documentAnswer(clientId, clientMetadata(known.name, known.redirectUris));
    }
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      started = 0;
    }
    if (started >= fetchesPerMinute || running >= fetchesAtOnce) {
      return unavailable();
    }
    started += 1;
    running += 1;
    try {
      return await Effect.runPromise(
        fetchDocument(deps, clientId),
        signal === undefined || signal === null ? {} : { signal },
      );
    } finally {
      running -= 1;
    }
  };
};
