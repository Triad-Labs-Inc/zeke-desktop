import {
  WhiteboardCardList,
  type WhiteboardCardRequestTarget,
  whiteboardCardsPath,
  WhiteboardCardsRequest,
  WhiteboardCardState,
  type WhiteboardCardStateKind,
  whiteboardCardStatePath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { noSuchDoc, noSuchWorkspace } from "../serverRefusals.ts";
import { bearer, encodeBody, jsonRequest, type ServerApiTransport } from "./transport.ts";
import type { DocsCallFailure } from "./types.ts";

const decodeCards = Schema.decodeUnknownEffect(WhiteboardCardList);
const decodeState = Schema.decodeUnknownEffect(WhiteboardCardState);
const encodeRequest = Schema.encodeEffect(WhiteboardCardsRequest);

/** A deck or workbook can be a few megabytes. */
const stateTimeout = "60 seconds";

/** What a whiteboard's cards show the token's person (`WhiteboardCards.ts` in `@zeke/shared`). */
export interface WhiteboardCardsApi {
  /** One card for each target, in order; at most `whiteboardCardsMaxTargets`. */
  whiteboardCards(
    token: string,
    workspaceId: string,
    targets: ReadonlyArray<WhiteboardCardRequestTarget>,
  ): Effect.Effect<WhiteboardCardList, DocsCallFailure>;
  /** A deck, speaker notes included, or a workbook; `DocNotFound` for one the person may not open. */
  whiteboardCardState(
    token: string,
    workspaceId: string,
    kind: WhiteboardCardStateKind,
    docId: string,
  ): Effect.Effect<WhiteboardCardState, DocsCallFailure>;
}

export const makeWhiteboardCardsApi = ({
  sendReadingRefusals,
}: ServerApiTransport): WhiteboardCardsApi => ({
  whiteboardCards: (token, workspaceId, targets) =>
    Effect.flatMap(encodeBody(encodeRequest({ targets })), (body) =>
      sendReadingRefusals(
        whiteboardCardsPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace],
        decodeCards,
      ),
    ),

  whiteboardCardState: (token, workspaceId, kind, docId) =>
    sendReadingRefusals(
      whiteboardCardStatePath(workspaceId, kind, docId),
      { method: "GET", headers: bearer(token), timeout: stateTimeout },
      [noSuchWorkspace, noSuchDoc],
      decodeState,
    ),
});
