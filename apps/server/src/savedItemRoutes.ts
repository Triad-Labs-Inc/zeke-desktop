import type {
  SavedItemDetails,
  SavedItemsCursor,
  SavedItemsQuery,
  WorkspaceMember,
} from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  isSavedItemStatus,
  type SavedItem,
  SavedItemsDueCount,
  savedItemsMaxLimit,
  savedItemsPageSize,
  SavedItemsList,
  SaveMessageRequest,
  SavedItem as SavedItemSchema,
  UpdateSavedItemRequest,
} from "@zeke/shared";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { uuidPattern } from "@zeke/shared/uuids";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "./channelLists.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeOptionalJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { onlyKnownNamesOnce, readLimit } from "./listQueries.ts";
import { SavedItems } from "./SavedItems.ts";
import { signedInMember, signedInMemberAndChannel } from "./signedInRequests.ts";
import { tellSavedItemsChanged } from "./tellOwnRooms.ts";
import { wirePersonOf } from "./threadRoutes.ts";

/**
 * The "Save for later" routes (`SavedItems.ts` in `@zeke/shared` says what
 * each answers):
 *
 * - `GET /api/workspaces/<id>/saved`, with optional `status`,
 *   `remindersOnly=1`, `limit` (1 to `savedItemsMaxLimit`) and `cursor`:
 *   answers `SavedItemsList`.
 * - `GET /api/workspaces/<id>/saved/due-count`: answers `SavedItemsDueCount`.
 * - `PATCH /api/workspaces/<id>/saved/<savedItemId>` with
 *   `UpdateSavedItemRequest`: answers the `SavedItem`.
 * - `DELETE /api/workspaces/<id>/saved/<savedItemId>`: answers
 *   `SavedItemsDueCount`.
 * - `PUT …/channels/<channelId>/messages/<messageId>/save` with an optional
 *   `SaveMessageRequest`: answers the `SavedItem`; `DELETE` unsaves it and
 *   answers `SavedItemsDueCount`.
 *
 * Every write needs `content-type: application/json`, and tells the
 * person's own connections `SavedItemsChanged` with their due count read
 * after it; nobody else hears of anyone's saved items. Any other or
 * repeated query name, or a value not of its form, is 400.
 */

const encodeSavedItemsList = HttpServerResponse.schemaJson(SavedItemsList);
const encodeSavedItem = HttpServerResponse.schemaJson(SavedItemSchema);
const encodeSavedItemsDueCount = HttpServerResponse.schemaJson(SavedItemsDueCount);

const invalidListRequest = new InvalidWorkspaceRequest({
  message: `Ask for saved items with no query, or with status, remindersOnly=1, a limit of 1 to ${savedItemsMaxLimit} and the cursor the page before answered.`,
});

const invalidSaveRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like {} or { "remindAt": "2026-12-07T09:00:00Z" }.',
});

const invalidUpdateRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "status": "completed" } or { "remindAt": "2026-12-07T09:00:00Z" }, with at least one of them.',
});

/** A page's cursor as the wire carries it. */
const cursorText = (cursor: SavedItemsCursor) =>
  `${String(cursor.bucket)}~${cursor.remindKey}~${cursor.updatedAt}~${cursor.id}`;

/** A cursor read back from {@link cursorText}, or `undefined` when it is not one. */
const readCursor = (text: string): SavedItemsCursor | undefined => {
  const [bucket, remindKey, updatedAt, id, ...rest] = text.split("~");
  if (
    bucket === undefined ||
    remindKey === undefined ||
    updatedAt === undefined ||
    id === undefined ||
    rest.length > 0 ||
    !/^[0-2]$/.test(bucket) ||
    !(remindKey === "infinity" || isUtcInstantText(remindKey)) ||
    !isUtcInstantText(updatedAt) ||
    !uuidPattern.test(id)
  ) {
    return undefined;
  }
  return { bucket: Number(bucket), remindKey, updatedAt, id: id.toLowerCase() };
};

/** The query of `GET saved`, or `undefined` when it is not one. */
const readListQuery = (query: URLSearchParams): SavedItemsQuery | undefined => {
  if (!onlyKnownNamesOnce(query, new Set(["status", "remindersOnly", "limit", "cursor"]))) {
    return undefined;
  }
  const status = query.get("status") ?? "in_progress";
  const remindersOnly = query.get("remindersOnly");
  const limit = readLimit(query, savedItemsPageSize, savedItemsMaxLimit);
  const rawCursor = query.get("cursor");
  const cursor = rawCursor === null ? undefined : readCursor(rawCursor);
  if (
    !isSavedItemStatus(status) ||
    (remindersOnly !== null && remindersOnly !== "1") ||
    limit === undefined ||
    (rawCursor !== null && cursor === undefined)
  ) {
    return undefined;
  }
  return { status, remindersOnly: remindersOnly === "1", limit, cursor };
};

const wireDate = (date: Date | null) => (date === null ? null : DateTime.fromDateUnsafe(date));

/** A saved item as the wire carries it. */
const toWireSavedItem = (item: SavedItemDetails): SavedItem => ({
  _tag: "SavedItem",
  id: item.id,
  workspaceId: item.workspaceId,
  messageId: item.messageId,
  status: item.status,
  remindAt: wireDate(item.remindAt),
  remindedAt: wireDate(item.remindedAt),
  isDue: item.isDue,
  savedAt: DateTime.fromDateUnsafe(item.savedAt),
  updatedAt: DateTime.fromDateUnsafe(item.updatedAt),
  channelId: item.channelId,
  channelKind: item.channelKind,
  channelName: item.channelName,
  channelVisibility: item.channelVisibility,
  people: item.people,
  slackPeople: wireConversationSlackPeople(item.slackPeople),
  parentMessageId: item.parentMessageId,
  sequence: item.sequence,
  text: item.text,
  author: wirePersonOf(item.author),
  slackAuthor: item.slackAuthor,
  messageCreatedAt: DateTime.fromDateUnsafe(item.messageCreatedAt),
  replyCount: item.replyCount,
  fileCount: item.fileCount,
  docShared: item.docShared,
});

/** The person's due count now, told to their own connections. */
const tellChanged = (member: WorkspaceMember) =>
  Effect.gen(function* () {
    const due = yield* (yield* SavedItems).dueCount(member);
    yield* tellSavedItemsChanged(member, due.dueCount);
    return due;
  });

const dueCountAnswer = (due: { readonly dueCount: number; readonly inProgressCount: number }) =>
  encodeSavedItemsDueCount(
    { _tag: "SavedItemsDueCount", dueCount: due.dueCount, inProgressCount: due.inProgressCount },
    privateResponse,
  );

/** `GET /api/workspaces/<id>/saved`. */
const listSaved = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readListQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidListRequest;
    }
    const page = yield* (yield* SavedItems).list(member, query);
    return yield* encodeSavedItemsList(
      {
        _tag: "SavedItemsList",
        items: page.items.map(toWireSavedItem),
        counts: page.counts,
        nextCursor: page.nextCursor === null ? null : cursorText(page.nextCursor),
      },
      privateResponse,
    );
  });

/** `GET /api/workspaces/<id>/saved/due-count`. */
const readDueCount = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (new URL(request.originalUrl).search !== "") {
      return yield* invalidListRequest;
    }
    return yield* dueCountAnswer(yield* (yield* SavedItems).dueCount(member));
  });

/** `PATCH /api/workspaces/<id>/saved/<savedItemId>`. */
const updateSaved = (rawWorkspaceId: string, rawSavedItemId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(UpdateSavedItemRequest, invalidUpdateRequest);
    if (body.status === undefined && body.remindAt === undefined) {
      return yield* invalidUpdateRequest;
    }
    const updated = yield* (yield* SavedItems).update(member, rawSavedItemId, {
      status: body.status,
      remindAt:
        body.remindAt === undefined
          ? undefined
          : body.remindAt === null
            ? null
            : DateTime.toDateUtc(body.remindAt),
    });
    yield* tellChanged(member);
    return yield* encodeSavedItem(toWireSavedItem(updated), privateResponse);
  });

/** `DELETE /api/workspaces/<id>/saved/<savedItemId>`. */
const deleteSaved = (rawWorkspaceId: string, rawSavedItemId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    yield* (yield* SavedItems).remove(member, rawSavedItemId);
    return yield* dueCountAnswer(yield* tellChanged(member));
  });

/** `PUT` (`on`) or `DELETE …/channels/<channelId>/messages/<messageId>/save`. */
const setSaved = (
  rawWorkspaceId: string,
  rawChannelId: string,
  rawMessageId: string,
  on: boolean,
) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndChannel(rawWorkspaceId, rawChannelId);
    const savedItems = yield* SavedItems;
    if (!on) {
      yield* requireJsonContentType;
      const removed = yield* savedItems.unsave(access, rawMessageId);
      const due = removed ? yield* tellChanged(member) : yield* savedItems.dueCount(member);
      return yield* dueCountAnswer(due);
    }
    const body = yield* decodeOptionalJsonBody(SaveMessageRequest, {}, invalidSaveRequest);
    const remindAt =
      body.remindAt === undefined || body.remindAt === null
        ? null
        : DateTime.toDateUtc(body.remindAt);
    const saved = yield* savedItems.save(access, rawMessageId, remindAt);
    yield* tellChanged(member);
    return yield* encodeSavedItem(toWireSavedItem(saved), privateResponse);
  });

/**
 * The route for `method` on `/api/workspaces/<id>/saved` and the paths
 * under it (`itemPath`, not yet decoded), or `undefined`.
 */
export const routeWorkspaceSaved = (
  method: string,
  rawWorkspaceId: string,
  itemPath: ReadonlyArray<string>,
) => {
  const [item, ...rest] = itemPath;
  if (rest.length > 0) {
    return undefined;
  }
  if (item === undefined) {
    return method === "GET" ? answerFailures(listSaved(rawWorkspaceId)) : undefined;
  }
  if (item === "due-count") {
    return method === "GET" ? answerFailures(readDueCount(rawWorkspaceId)) : undefined;
  }
  const savedItemId = decodeSegment(item);
  if (method === "PATCH") return answerFailures(updateSaved(rawWorkspaceId, savedItemId));
  if (method === "DELETE") return answerFailures(deleteSaved(rawWorkspaceId, savedItemId));
  return undefined;
};

/** The route for `method` on `…/messages/<messageId>/save`, or `undefined`. */
export const routeMessageSave = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  rawMessageId: string,
) =>
  method === "PUT" || method === "DELETE"
    ? answerFailures(setSaved(rawWorkspaceId, rawChannelId, rawMessageId, method === "PUT"))
    : undefined;
