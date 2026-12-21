import {
  type MessageNotFound,
  messageSavePath,
  SavedItem,
  type SavedItemNotFound,
  savedItemPath,
  SavedItemsDueCount,
  savedItemsDueCountPath,
  SavedItemsList,
  type SavedItemStatus,
  SaveMessageRequest,
  UpdateSavedItemRequest,
  workspaceSavedItemsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  noSuchChannel,
  noSuchMessage,
  noSuchSavedItem,
  noSuchWorkspace,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  type ServerApiTransport,
} from "./transport.ts";
import type { ChannelsCallFailure, RequestNotEncoded, WorkspaceCallFailure } from "./types.ts";

const decodeSavedItemsList = Schema.decodeUnknownEffect(SavedItemsList);
const decodeSavedItem = Schema.decodeUnknownEffect(SavedItem);
const decodeSavedItemsDueCount = Schema.decodeUnknownEffect(SavedItemsDueCount);
const encodeSaveMessage = Schema.encodeEffect(SaveMessageRequest);
const encodeUpdateSavedItem = Schema.encodeEffect(UpdateSavedItemRequest);

/** What a page of saved items asks for (see `workspaceSavedItemsPath`). */
export interface SavedItemsQuery {
  readonly status: SavedItemStatus;
  readonly remindersOnly: boolean;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** Every way saving or unsaving a message can fail. */
export type SaveMessageFailure = ChannelsCallFailure | MessageNotFound;

/** Every way changing or removing a saved item can fail. */
export type SavedItemCallFailure = WorkspaceCallFailure | SavedItemNotFound | RequestNotEncoded;

export interface SavedItemsApi {
  /** A page of the person's saved items, at `GET …/workspaces/<id>/saved`. */
  listSavedItems(
    token: string,
    workspaceId: string,
    query: SavedItemsQuery,
  ): Effect.Effect<SavedItemsList, WorkspaceCallFailure>;

  /** How many of the person's saved items are due, at `GET …/saved/due-count`. */
  savedItemsDueCount(
    token: string,
    workspaceId: string,
  ): Effect.Effect<SavedItemsDueCount, WorkspaceCallFailure>;

  /**
   * Saves message `messageId` for later, with `PUT …/messages/<id>/save`
   * and its reminder (`null` for none), answered with its saved item.
   */
  saveMessage(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    remindAt: SaveMessageRequest["remindAt"],
  ): Effect.Effect<SavedItem, SaveMessageFailure | RequestNotEncoded>;

  /** Unsaves message `messageId`, with `DELETE …/messages/<id>/save`. */
  unsaveMessage(
    token: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Effect.Effect<SavedItemsDueCount, SaveMessageFailure>;

  /** Changes saved item `savedItemId`, with `PATCH …/saved/<id>`. */
  updateSavedItem(
    token: string,
    workspaceId: string,
    savedItemId: string,
    change: UpdateSavedItemRequest,
  ): Effect.Effect<SavedItem, SavedItemCallFailure>;

  /** Removes saved item `savedItemId`, with `DELETE …/saved/<id>`. */
  deleteSavedItem(
    token: string,
    workspaceId: string,
    savedItemId: string,
  ): Effect.Effect<SavedItemsDueCount, SavedItemCallFailure>;
}

export const makeSavedItemsApi = ({ sendReadingRefusals }: ServerApiTransport): SavedItemsApi => ({
  listSavedItems: (token, workspaceId, query) =>
    sendReadingRefusals(
      workspaceSavedItemsPath(workspaceId, {
        status: query.status,
        remindersOnly: query.remindersOnly,
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      }),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSavedItemsList,
    ),

  savedItemsDueCount: (token, workspaceId) =>
    sendReadingRefusals(
      savedItemsDueCountPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSavedItemsDueCount,
    ),

  saveMessage: (token, workspaceId, channelId, messageId, remindAt) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSaveMessage(remindAt === undefined ? {} : { remindAt }));
      return yield* sendReadingRefusals(
        messageSavePath(workspaceId, channelId, messageId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodeSavedItem,
      );
    }),

  unsaveMessage: (token, workspaceId, channelId, messageId) =>
    sendReadingRefusals(
      messageSavePath(workspaceId, channelId, messageId),
      bodylessJsonRequest("DELETE", bearer(token)),
      [noSuchWorkspace, noSuchChannel, noSuchMessage],
      decodeSavedItemsDueCount,
    ),

  updateSavedItem: (token, workspaceId, savedItemId, change) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeUpdateSavedItem(change));
      return yield* sendReadingRefusals(
        savedItemPath(workspaceId, savedItemId),
        jsonRequest("PATCH", body, bearer(token)),
        [noSuchWorkspace, noSuchSavedItem],
        decodeSavedItem,
      );
    }),

  deleteSavedItem: (token, workspaceId, savedItemId) =>
    sendReadingRefusals(
      savedItemPath(workspaceId, savedItemId),
      bodylessJsonRequest("DELETE", bearer(token)),
      [noSuchWorkspace, noSuchSavedItem],
      decodeSavedItemsDueCount,
    ),
});
