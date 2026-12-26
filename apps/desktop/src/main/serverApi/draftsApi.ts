import {
  type ChannelNotFound,
  channelDraftPath,
  type InvalidWorkspaceRequest,
  MessageDraftEnded,
  type MessageDraftLimitReached,
  MessageDraftsList,
  type NotSignedIn,
  SaveMessageDraftRequest,
  SaveMessageDraftResult,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  workspaceDraftPath,
  workspaceDraftsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  messageDraftLimitReached,
  noSuchChannel,
  noSuchWorkspace,
  notAllowedOrInvalid,
  refusalTagOf,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  failureFor,
  jsonRequest,
  type ServerApiTransport,
  unexpectedAnswer,
} from "./transport.ts";
import {
  type ChannelsCallFailure,
  type RequestNotEncoded,
  RouteMissing,
  type ServerUnreachable,
} from "./types.ts";

const decodeDrafts = Schema.decodeUnknownEffect(MessageDraftsList);
const decodeSaved = Schema.decodeUnknownEffect(SaveMessageDraftResult);
const decodeEnded = Schema.decodeUnknownEffect(MessageDraftEnded);
const encodeSave = Schema.encodeEffect(SaveMessageDraftRequest);

export type ListDraftsFailure = NotSignedIn | WorkspaceNotFound | ServerUnreachable | RouteMissing;
export type SaveDraftFailure =
  | ChannelsCallFailure
  | ChannelNotFound
  | InvalidWorkspaceRequest
  | MessageDraftLimitReached
  | RequestNotEncoded;
export type DeleteDraftFailure =
  | NotSignedIn
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | InvalidWorkspaceRequest
  | ServerUnreachable;

/** The person's own drafts (`MessageDrafts.ts` in `@zeke/shared` says how the calls go together). */
export interface DraftsApi {
  /** Every draft they can still send, at `GET …/drafts`; a server from before drafts: `RouteMissing`. */
  listDrafts(
    token: string,
    workspaceId: string,
  ): Effect.Effect<MessageDraftsList, ListDraftsFailure>;
  /** Saves a box's draft, with `PUT …/channels/<channelId>/drafts/<draftId>`. */
  saveDraft(
    token: string,
    workspaceId: string,
    channelId: string,
    draftId: string,
    draft: SaveMessageDraftRequest,
  ): Effect.Effect<SaveMessageDraftResult, SaveDraftFailure>;
  /** Ends a draft for good, with `DELETE …/drafts/<draftId>`. */
  deleteDraft(
    token: string,
    workspaceId: string,
    draftId: string,
  ): Effect.Effect<MessageDraftEnded, DeleteDraftFailure>;
}

export const makeDraftsApi = ({ send, sendReadingRefusals }: ServerApiTransport): DraftsApi => ({
  listDrafts: (token, workspaceId) =>
    Effect.gen(function* () {
      const { status, body } = yield* send(workspaceDraftsPath(workspaceId), {
        method: "GET",
        headers: bearer(token),
        readRefusalBody: true,
      });
      if (status === 404 && refusalTagOf(body) === undefined) {
        return yield* new RouteMissing();
      }
      if (status !== 200) {
        return yield* failureFor(status, body, [noSuchWorkspace]);
      }
      return yield* decodeDrafts(body).pipe(Effect.mapError(() => unexpectedAnswer));
    }),

  saveDraft: (token, workspaceId, channelId, draftId, draft) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSave(draft));
      return yield* sendReadingRefusals(
        channelDraftPath(workspaceId, channelId, draftId),
        jsonRequest("PUT", body, bearer(token)),
        [...notAllowedOrInvalid, noSuchWorkspace, noSuchChannel, messageDraftLimitReached],
        decodeSaved,
      );
    }),

  deleteDraft: (token, workspaceId, draftId) =>
    sendReadingRefusals(
      workspaceDraftPath(workspaceId, draftId),
      bodylessJsonRequest("DELETE", bearer(token)),
      [...notAllowedOrInvalid, noSuchWorkspace],
      decodeEnded,
    ),
});
