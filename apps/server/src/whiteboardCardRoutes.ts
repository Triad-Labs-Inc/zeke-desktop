import type { WhiteboardCardDetails, WhiteboardCardQuery } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  type WhiteboardCard,
  WhiteboardCardList,
  type WhiteboardCardLocked,
  type WhiteboardCardRequestTarget,
  whiteboardCardsMaxTargets,
  WhiteboardCardsRequest,
  WhiteboardSheetCardData,
} from "@zeke/shared";
import { ByteSize, DateTime, Effect } from "effect";
import { Base64 } from "effect/encoding";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocRooms } from "./DocRooms.ts";
import { docKindFormatOf, readWholeState } from "./docs/docKindFormats.ts";
import { docNotFound, Docs } from "./Docs.ts";
import { answerFailures, decodeJsonBody, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { signedInMember } from "./signedInRequests.ts";
import { wirePersonOf } from "./threadRoutes.ts";

/**
 * What a whiteboard's cards show, under
 * `/api/workspaces/<id>/whiteboard-cards` (`WhiteboardCards.ts` in
 * `@zeke/shared`):
 *
 * - `POST` with a list of targets: a card for each, in order.
 * - `GET sheets/<docId>`: one workbook as its room holds it, for the client
 *   to calculate and draw.
 *
 * Neither names a board: whoever may edit one chooses where its cards
 * point, so a board's id would prove nothing about them. Each target is
 * checked for the person asking, and a target they may not see answers
 * exactly as one that never existed.
 */

const encodeCards = HttpServerResponse.schemaJson(WhiteboardCardList);
const encodeSheetData = HttpServerResponse.schemaJson(WhiteboardSheetCardData);

const invalidCardsRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "targets": [{ "kind": "doc", "docId": "<uuid>" }] } with 1 to ${whiteboardCardsMaxTargets} targets.`,
});

/** Room for the most targets, each with its longest ids. */
const maxCardsBodySize = ByteSize.kibibytes(32);

const lockedCard: WhiteboardCardLocked = { _tag: "WhiteboardCardLocked" };

/** A picture address longer than this (an inlined picture) would make 50 cards megabytes. */
const maxPictureAddressLength = 2_048;

const cardQueryOf = (target: WhiteboardCardRequestTarget): WhiteboardCardQuery => {
  switch (target.kind) {
    case "message":
      return target;
    case "doc":
      return { kind: "doc", docId: target.docId };
    case "slides":
      return { kind: "slides", docId: target.docId, blockId: target.slideId };
    case "sheets":
      return { kind: "sheets", docId: target.docId, blockId: target.sheetId };
  }
  return target satisfies never;
};

const wireCardOf = (card: WhiteboardCardDetails | null): WhiteboardCard => {
  if (card === null) {
    return lockedCard;
  }
  if (card.kind !== "message") {
    return {
      _tag: "WhiteboardDocCard",
      ...card,
      editedAt: DateTime.fromDateUnsafe(card.editedAt),
    };
  }
  const { kind: _kind, author, createdAt, editedAt, ...message } = card;
  const image = author?.image ?? null;
  return {
    _tag: "WhiteboardMessageCard",
    ...message,
    author: wirePersonOf(
      author === null
        ? null
        : {
            ...author,
            image: image !== null && image.length <= maxPictureAddressLength ? image : null,
          },
    ),
    createdAt: DateTime.fromDateUnsafe(createdAt),
    editedAt: editedAt === null ? null : DateTime.fromDateUnsafe(editedAt),
  };
};

/** `POST /api/workspaces/<id>/whiteboard-cards`. */
const readCards = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const { targets } = yield* decodeJsonBody(WhiteboardCardsRequest, invalidCardsRequest, {
      maxBodySize: maxCardsBodySize,
    });
    const cards = yield* (yield* Docs).whiteboardCards(member, targets.map(cardQueryOf));
    return yield* encodeCards(
      { _tag: "WhiteboardCardList", cards: cards.map(wireCardOf) },
      privateResponse,
    );
  });

/** `GET /api/workspaces/<id>/whiteboard-cards/sheets/<docId>`. */
const readSheetData = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const access = yield* (yield* Docs).accessOf(member, rawDocId, ["sheets"]);
    const room = yield* (yield* DocRooms).readSnapshot(access.docId);
    const answer = (formatVersion: number, snapshot: Uint8Array | null) =>
      encodeSheetData(
        {
          _tag: "WhiteboardSheetCardData",
          docId: access.docId,
          formatVersion,
          snapshot: snapshot === null ? null : Base64.encode(snapshot),
        },
        privateResponse,
      );
    if (room === null) {
      return yield* answer(access.formatVersion, null);
    }
    if (
      room.workspaceId !== access.workspaceId ||
      room.docId !== access.docId ||
      room.kind !== access.docKind
    ) {
      yield* Effect.logWarning("A workbook card found another doc in its room.");
      return yield* docNotFound;
    }
    // Without its comment anchors: a viewer may not know its comments.
    const whole = readWholeState(docKindFormatOf(room.kind), room.update);
    if (whole === null) {
      yield* Effect.logWarning("A workbook card could not read its room's copy.");
      return yield* docNotFound;
    }
    return yield* answer(room.formatVersion, whole.stripped);
  });

/**
 * The route for `rest`, the segments after `whiteboard-cards`, with its
 * failures answered, or `undefined` when there is none.
 */
export const routeWhiteboardCards = (
  method: string,
  workspaceId: string,
  rest: ReadonlyArray<string>,
) => {
  const [collection, docId, ...more] = rest;
  if (collection === undefined) {
    return method === "POST" ? answerFailures(readCards(workspaceId)) : undefined;
  }
  return collection === "sheets" && docId !== undefined && more.length === 0 && method === "GET"
    ? answerFailures(readSheetData(workspaceId, decodeSegment(docId)))
    : undefined;
};
