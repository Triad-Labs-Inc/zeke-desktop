import { docKindsQueryName } from "@zeke/shared/docRules";
import { docLiveSocketUrl } from "@zeke/shared/docUrls";
import { withDesktopDocKinds } from "../../desktopDocKinds.ts";

/**
 * The server's routes that list, search or open docs, which read the doc
 * kinds a client opens (`requestedDocKinds` on the server): a workspace's
 * docs and every route of one doc (its live connection included), a
 * Space's docs, search, and the Inbox. Other routes are left alone: some
 * refuse a query name they do not know (`onlyKnownNamesOnce`).
 */
const docKindsRoutes: ReadonlyArray<RegExp> = [
  /^\/api\/workspaces\/[^/]+\/docs(\/.*)?$/,
  /^\/api\/workspaces\/[^/]+\/spaces\/[^/]+\/docs$/,
  /^\/api\/workspaces\/[^/]+\/search$/,
  /^\/api\/workspaces\/[^/]+\/inbox(\/mark-all-read)?$/,
];

/**
 * `path` (a route, or a socket's whole address) asking for this build's
 * doc kinds (`desktopDocKinds.ts`) when it is a doc route; else as it is.
 * Every request of `transport.ts` goes through it, so no route asks for
 * them on its own.
 */
export const withDocKindsOnDocRoutes = (path: string): string => {
  const { pathname, searchParams } = new URL(path, "http://route.invalid");
  return docKindsRoutes.some((route) => route.test(pathname)) &&
    !searchParams.has(docKindsQueryName)
    ? withDesktopDocKinds(path)
    : path;
};

/** The doc's live connection on the server at `address`, asking for this build's kinds. */
export const desktopDocLiveSocketUrl = (address: string, workspaceId: string, docId: string) =>
  withDocKindsOnDocRoutes(docLiveSocketUrl(address, workspaceId, docId));
