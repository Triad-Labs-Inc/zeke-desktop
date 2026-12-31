import {
  isSearchCursorOf,
  type SearchHitDetails,
  type SearchMessageHitDetails,
  type WorkspaceSearchQuery,
} from "@zeke/db";
import { InvalidWorkspaceRequest, type SearchMessageHit, SearchResults } from "@zeke/shared/Server";
import {
  isSearchFileType,
  isSearchSort,
  isSearchTab,
  searchMaxAuthorUserIdLength,
  searchMaxLimit,
  searchMaxQueryLength,
  searchPageSize,
} from "@zeke/shared/searchQuery";
import { docKindsQueryName, parseDocKinds } from "@zeke/shared/docRules";
import { uuidPattern } from "@zeke/shared/uuids";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "./channelLists.ts";
import { answerFailures, privateResponse } from "./jsonRoutes.ts";
import { onlyKnownNamesOnce, readLimit } from "./listQueries.ts";
import { Search } from "./Search.ts";
import { signedInMember } from "./signedInRequests.ts";
import { wirePersonOf } from "./threadRoutes.ts";

/**
 * The search route, `GET /api/workspaces/<id>/search`
 * (`workspaceSearchPath`): answers `SearchResults`, one page of one tab,
 * only of what the person may read now. It checks sign-in, then
 * `Workspaces.memberOf`, then the query:
 *
 * - `q`: free text, at most `searchMaxQueryLength` long (the window
 *   resolves `in:` and `from:` to the ids below first);
 * - `tab` (`searchTabs`, `messages` by default), `sort` (`searchSorts`,
 *   `newest` by default), `fileType` (`searchFileTypes`, `all` by default);
 * - `channelId` (a uuid), `authorUserId`, `hasFile=1`, `hasLink=1`,
 *   `pinned=1` (messages only; docs read only `channelId` and
 *   `authorUserId`);
 * - `limit`: 1 to `searchMaxLimit` (`searchPageSize` by default);
 * - `afterKey` with `afterId`, both or neither, and `afterRank` exactly
 *   for `relevant` messages, docs or files: the `nextCursor` of the page before;
 * - `kinds`: the doc kinds the client can open (`parseDocKinds`); without
 *   it the Docs tab finds prose docs only, as older desktop builds and the
 *   mobile app expect.
 *
 * Any other or repeated name, or a value not of its form, is 400
 * `InvalidWorkspaceRequest`. Nothing here logs the words searched.
 */

const encodeSearchResults = HttpServerResponse.schemaJson(SearchResults);

const invalidSearchRequest = new InvalidWorkspaceRequest({
  message:
    "Search with q, tab, channelId, authorUserId, hasFile=1, hasLink=1, pinned=1, fileType, sort, limit, kinds, and afterKey with afterId (and afterRank) as the page before answered them.",
});

const knownNames = new Set([
  "q",
  "tab",
  "channelId",
  "authorUserId",
  "hasFile",
  "hasLink",
  "pinned",
  "fileType",
  "sort",
  "limit",
  "afterKey",
  "afterId",
  "afterRank",
  docKindsQueryName,
]);

/** A text Postgres can take as a parameter: no NUL. */
const isStorableText = (text: string) => !text.includes("\u0000");

/**
 * The query of `GET search`, or `undefined` when it is not one (see the
 * top of this file).
 */
const readSearchQuery = (query: URLSearchParams): WorkspaceSearchQuery | undefined => {
  if (!onlyKnownNamesOnce(query, knownNames)) {
    return undefined;
  }
  const text = query.get("q") ?? "";
  const tab = query.get("tab") ?? "messages";
  const sort = query.get("sort") ?? "newest";
  const fileType = query.get("fileType") ?? "all";
  const rawHasFile = query.get("hasFile");
  const rawHasLink = query.get("hasLink");
  const rawPinned = query.get("pinned");
  const limit = readLimit(query, searchPageSize, searchMaxLimit);
  if (
    limit === undefined ||
    text.length > searchMaxQueryLength ||
    !isStorableText(text) ||
    !isSearchTab(tab) ||
    !isSearchSort(sort) ||
    !isSearchFileType(fileType) ||
    (rawHasFile !== null && rawHasFile !== "1") ||
    (rawHasLink !== null && rawHasLink !== "1") ||
    (rawPinned !== null && rawPinned !== "1")
  ) {
    return undefined;
  }
  const channelId = query.get("channelId");
  if (channelId !== null && !uuidPattern.test(channelId)) {
    return undefined;
  }
  const authorUserId = query.get("authorUserId");
  if (
    authorUserId !== null &&
    (authorUserId === "" ||
      authorUserId.length > searchMaxAuthorUserIdLength ||
      !isStorableText(authorUserId))
  ) {
    return undefined;
  }
  const key = query.get("afterKey");
  const id = query.get("afterId");
  const rank = query.get("afterRank");
  if ((key === null) !== (id === null) || (key === null && rank !== null)) {
    return undefined;
  }
  const cursor =
    key === null || id === null
      ? undefined
      : { key, id: tab === "people" ? id : id.toLowerCase(), rank };
  if (cursor !== undefined && !isSearchCursorOf(tab, sort, cursor)) {
    return undefined;
  }
  const docKinds = parseDocKinds(query.getAll(docKindsQueryName));
  if (docKinds === undefined) {
    return undefined;
  }
  return {
    tab,
    text,
    channelId: channelId?.toLowerCase(),
    authorUserId: authorUserId ?? undefined,
    hasFile: rawHasFile === "1",
    hasLink: rawHasLink === "1",
    pinned: rawPinned === "1",
    fileType,
    sort,
    limit,
    cursor,
    docKinds,
  };
};

/** A message hit as the wire carries it. */
export const toWireMessageHit = ({
  kind: _kind,
  ...hit
}: SearchMessageHitDetails): SearchMessageHit => ({
  ...hit,
  slackPeople: wireConversationSlackPeople(hit.slackPeople),
  _tag: "SearchMessageHit",
  author: wirePersonOf(hit.author),
  createdAt: DateTime.fromDateUnsafe(hit.createdAt),
});

/** A hit as the wire carries it. */
const toWireHit = (hit: SearchHitDetails) => {
  if (hit.kind === "message") {
    return toWireMessageHit(hit);
  }
  if (hit.kind === "doc") {
    const { kind: _kind, ...rest } = hit;
    return {
      ...rest,
      _tag: "SearchDocHit" as const,
      editedAt: DateTime.fromDateUnsafe(hit.editedAt),
      updatedAt: DateTime.fromDateUnsafe(hit.updatedAt),
    };
  }
  if (hit.kind === "file") {
    const { kind: _kind, fileKind, ...rest } = hit;
    return {
      ...rest,
      slackPeople: wireConversationSlackPeople(hit.slackPeople),
      _tag: "SearchFileHit" as const,
      kind: fileKind,
      author: wirePersonOf(hit.author),
      createdAt: DateTime.fromDateUnsafe(hit.createdAt),
    };
  }
  if (hit.kind === "channel") {
    const { kind: _kind, ...rest } = hit;
    return {
      ...rest,
      _tag: "SearchChannelHit" as const,
      createdAt: DateTime.fromDateUnsafe(hit.createdAt),
    };
  }
  const { kind: _kind, ...rest } = hit;
  return { ...rest, _tag: "SearchPersonHit" as const };
};

/** `GET /api/workspaces/<id>/search`. */
const search = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readSearchQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidSearchRequest;
    }
    const results = yield* (yield* Search).search(member, query);
    return yield* encodeSearchResults(
      {
        _tag: "SearchResults",
        tab: results.tab,
        hits: results.hits.map(toWireHit),
        nextCursor: results.nextCursor,
      },
      privateResponse,
    );
  });

/** The route for `method` on `/api/workspaces/<id>/search`, or `undefined`. */
export const routeWorkspaceSearch = (method: string, rawWorkspaceId: string) =>
  method === "GET" ? answerFailures(search(rawWorkspaceId)) : undefined;
