import { AccountId, ChannelId, MessageId, WorkspaceId, WorkspaceSearchOptions } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import type { SearchAnswer } from "../../searchIpc.ts";
import { Search, searchNotices } from "./Search.ts";

/**
 * The main process's answers to the window's search calls, without
 * Electron: `index.ts` registers each with `ipcMain.handle` (for the app's
 * own page only, `answerWindowCalls`), and tests call them directly. The
 * window is not trusted: its arguments are decoded first, and a bad one
 * asks nothing of the server.
 */

const Workspace = { accountId: AccountId, workspaceId: WorkspaceId };
const decodeSearch = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace, options: WorkspaceSearchOptions }),
);
/** A message or a file's message (`messageId`), or a channel found by name (both `null`). */
const decodeOpen = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    target: Schema.Union([
      Schema.Struct({
        channelId: ChannelId,
        parentMessageId: Schema.NullOr(MessageId),
        messageId: MessageId,
      }),
      Schema.Struct({
        channelId: ChannelId,
        parentMessageId: Schema.Null,
        messageId: Schema.Null,
      }),
    ]),
  }),
);

export interface SearchIpcHandlers {
  readonly [IpcChannel.searchWorkspace]: (input: unknown) => Effect.Effect<SearchAnswer>;
  readonly [IpcChannel.openSearchResult]: (input: unknown) => Effect.Effect<void>;
  readonly [IpcChannel.stopOpeningSearchResult]: () => Effect.Effect<void>;
}

const notValid = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export const makeSearchIpcHandlers = Effect.gen(function* () {
  const search = yield* Search;
  const handlers: SearchIpcHandlers = {
    [IpcChannel.searchWorkspace]: (input) => {
      const request = decodeSearch(input);
      if (Option.isNone(request)) {
        return notValid("a search").pipe(
          Effect.as({ status: "error", message: searchNotices.refused } as const),
        );
      }
      const { accountId, workspaceId, options } = request.value;
      return search.searchWorkspace(accountId, workspaceId, options);
    },
    [IpcChannel.openSearchResult]: (input) => {
      const request = decodeOpen(input);
      if (Option.isNone(request)) {
        return notValid("a search result to open");
      }
      const { accountId, workspaceId, target } = request.value;
      return search.openResult(
        { accountId, workspaceId, channelId: target.channelId },
        target.messageId === null
          ? null
          : { parentMessageId: target.parentMessageId, messageId: target.messageId },
      );
    },
    [IpcChannel.stopOpeningSearchResult]: () => search.stopOpening,
  };
  return handlers;
});
