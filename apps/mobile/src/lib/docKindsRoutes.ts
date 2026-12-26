import { type DocKind, docKindsQueryName, withDocKinds } from "@zeke/shared/docRules";
import { docLiveSocketUrl } from "@zeke/shared/docUrls";

/**
 * The document kinds this app opens and makes: prose docs, decks,
 * workbooks and whiteboards. Every route that lists, searches or opens docs
 * asks for them (`withDocKindsOnDocRoutes`), as the desktop app's main
 * process does (`docKindsRoutes.ts` there); a build that does not name a
 * kind never sees one.
 */
export const mobileDocKinds: ReadonlyArray<DocKind> = ["doc", "slides", "sheets", "whiteboard"];

/**
 * The server's routes that read the doc kinds a client opens: a
 * workspace's docs and every route of one doc (its live connection, check
 * and images included), a Space's docs, search, the Inbox, and the phone's
 * push registration, which keeps them for its doc pushes. Other routes are
 * left alone: some refuse a query name they do not know
 * (`onlyKnownNamesOnce`).
 */
const docKindsRoutes: ReadonlyArray<RegExp> = [
  /^\/api\/workspaces\/[^/]+\/docs(\/.*)?$/,
  /^\/api\/workspaces\/[^/]+\/spaces\/[^/]+\/docs$/,
  /^\/api\/workspaces\/[^/]+\/search$/,
  /^\/api\/workspaces\/[^/]+\/inbox(\/mark-all-read)?$/,
  /^\/api\/push\/devices$/,
];

/**
 * `path` (a route, or a socket's whole address) asking for
 * {@link mobileDocKinds} when it is one of those and does not name kinds
 * already; else as it is. Every request of `apiClient.ts` goes through it.
 */
export const withDocKindsOnDocRoutes = (path: string): string => {
  // Read by hand: React Native's `URL` has no working `searchParams`.
  const queryAt = path.indexOf("?");
  const pathname = (queryAt === -1 ? path : path.slice(0, queryAt)).replace(
    /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i,
    "",
  );
  const query = queryAt === -1 ? "" : path.slice(queryAt + 1);
  const namesKinds = query.split("&").some((pair) => pair.split("=")[0] === docKindsQueryName);
  return docKindsRoutes.some((route) => route.test(pathname)) && !namesKinds
    ? withDocKinds(path, mobileDocKinds)
    : path;
};

/** The doc's live connection on the server at `serverOrigin`, asking for this app's kinds. */
export const mobileDocLiveSocketUrl = (serverOrigin: string, workspaceId: string, docId: string) =>
  withDocKindsOnDocRoutes(docLiveSocketUrl(serverOrigin, workspaceId, docId));
