import type { PinDetails, PinnedMessageDetails, PinnedMessagesQuery } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  type MessagePin,
  PinMessageResult,
  type PinnedMessageItem,
  PinnedMessagesList,
  pinnedMessagesMaxLimit,
  pinnedMessagesPageSize,
} from "@zeke/shared/Server";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { uuidPattern } from "@zeke/shared/uuids";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { answerFailures, privateResponse, requireJsonContentType } from "./jsonRoutes.ts";
import { onlyKnownNamesOnce, readLimit } from "./listQueries.ts";
import { toMessage } from "./messageWire.ts";
import { Pins } from "./Pins.ts";
import { signedInAccess } from "./signedInRequests.ts";
import { tellPinsChanged } from "./tellRooms.ts";

/**
 * The pin routes (`Pins.ts` in `@zeke/shared` says who may do what):
 *
 * - `GET /api/workspaces/<id>/channels/<channelId>/pins`, with an optional
 *   `limit` (1 to `pinnedMessagesMaxLimit`) and `cursor` (the page before's
 *   `nextCursor`): answers `PinnedMessagesList`. Any other or repeated name,
 *   or a value not of its form, is 400 `InvalidWorkspaceRequest`.
 * - `PUT` and `DELETE …/channels/<channelId>/messages/<messageId>/pin`,
 *   with no body but `content-type: application/json`: pins or unpins the
 *   message and answers `PinMessageResult`. When a row changed, the room
 *   hears the message's change and `PinsChanged`.
 *
 * Each checks in the workspace routes' order: sign-in, then membership
 * and channel access in one query, then the query or the content type,
 * then the rule inside the operation.
 */

const encodePinnedMessagesList = HttpServerResponse.schemaJson(PinnedMessagesList);
const encodePinMessageResult = HttpServerResponse.schemaJson(PinMessageResult);

const invalidPinsRequest = new InvalidWorkspaceRequest({
  message: `Ask for pins with no query, or with a limit of 1 to ${pinnedMessagesMaxLimit} and the cursor the page before answered.`,
});

/** A page's cursor as the wire carries it: the pin's exact time and its message's id. */
const cursorText = (cursor: { readonly pinnedAt: string; readonly messageId: string }) =>
  `${cursor.pinnedAt}~${cursor.messageId}`;

/** A cursor read back from {@link cursorText}, or `undefined` when it is not one. */
const readCursor = (text: string) => {
  const [pinnedAt, messageId, ...rest] = text.split("~");
  return pinnedAt === undefined ||
    messageId === undefined ||
    rest.length > 0 ||
    !isUtcInstantText(pinnedAt) ||
    !uuidPattern.test(messageId)
    ? undefined
    : { pinnedAt, messageId: messageId.toLowerCase() };
};

/** The query of `GET pins`, or `undefined` when it is not one. */
const readPinsQuery = (query: URLSearchParams): PinnedMessagesQuery | undefined => {
  if (!onlyKnownNamesOnce(query, new Set(["limit", "cursor"]))) {
    return undefined;
  }
  const limit = readLimit(query, pinnedMessagesPageSize, pinnedMessagesMaxLimit);
  const rawCursor = query.get("cursor");
  const cursor = rawCursor === null ? undefined : readCursor(rawCursor);
  if (limit === undefined || (rawCursor !== null && cursor === undefined)) {
    return undefined;
  }
  return { limit, cursor };
};

const toWirePin = (pin: PinDetails): MessagePin => ({
  pinnedByUserId: pin.pinnedByUserId,
  pinnedByName: pin.pinnedByName,
  pinnedAt: DateTime.fromDateUnsafe(pin.pinnedAt),
});

/** A pinned message as the wire carries it: its message as a page by position has it. */
const toPinnedItem = ({ message, pin }: PinnedMessageDetails): PinnedMessageItem => {
  const wire = toMessage(message, true);
  return {
    id: wire.id,
    channelId: wire.channelId,
    sequence: wire.sequence,
    position: message.position,
    parentMessageId: message.reply?.parentMessageId ?? null,
    text: wire.text,
    mentions: wire.mentions,
    author: wire.author,
    slackAuthor: wire.slackAuthor ?? null,
    createdAt: wire.createdAt,
    editedAt: wire.editedAt ?? null,
    replyCount: message.thread?.replyCount ?? 0,
    files: wire.files ?? [],
    docShared: wire.docShared ?? null,
    ...toWirePin(pin),
    isSaved: message.isSaved,
  };
};

/** `GET /api/workspaces/<id>/channels/<channelId>/pins`. */
const listPins = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = readPinsQuery(new URL(request.originalUrl).searchParams);
    if (query === undefined) {
      return yield* invalidPinsRequest;
    }
    const page = yield* (yield* Pins).list(access, query);
    return yield* encodePinnedMessagesList(
      {
        _tag: "PinnedMessagesList",
        items: page.items.map(toPinnedItem),
        totalCount: page.totalCount,
        nextCursor: page.nextCursor === null ? null : cursorText(page.nextCursor),
      },
      privateResponse,
    );
  });

/** `PUT` (`on`) or `DELETE …/messages/<messageId>/pin`. */
const setPin = (rawWorkspaceId: string, rawChannelId: string, rawMessageId: string, on: boolean) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const pins = yield* Pins;
    const changed = on
      ? yield* pins.pin(access, rawMessageId)
      : yield* pins.unpin(access, rawMessageId);
    yield* tellPinsChanged(access, changed.change, changed.pinnedCount);
    return yield* encodePinMessageResult(
      {
        _tag: "PinMessageResult",
        pinned: changed.pinned,
        pinnedCount: changed.pinnedCount,
        pin: changed.pin === null ? null : toWirePin(changed.pin),
      },
      privateResponse,
    );
  });

/** The route for `method` on `…/channels/<channelId>/pins`, or `undefined`. */
export const routeChannelPins = (method: string, rawWorkspaceId: string, rawChannelId: string) =>
  method === "GET" ? answerFailures(listPins(rawWorkspaceId, rawChannelId)) : undefined;

/** The route for `method` on `…/messages/<messageId>/pin`, or `undefined`. */
export const routeMessagePin = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  rawMessageId: string,
) =>
  method === "PUT" || method === "DELETE"
    ? answerFailures(setPin(rawWorkspaceId, rawChannelId, rawMessageId, method === "PUT"))
    : undefined;
