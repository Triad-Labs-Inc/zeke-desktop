import { Context, Layer } from "effect";
import { makeChannelsApi, type ChannelsApi } from "./serverApi/channelsApi.ts";
import { makeConnectedAgentsApi, type ConnectedAgentsApi } from "./serverApi/connectedAgentsApi.ts";
import { makeDocMediaApi, type DocMediaApi } from "./serverApi/docMediaApi.ts";
import { makeDocsApi, type DocsApi } from "./serverApi/docsApi.ts";
import { makeDraftsApi, type DraftsApi } from "./serverApi/draftsApi.ts";
import { makeFilesApi, type FilesApi } from "./serverApi/filesApi.ts";
import { makeInboxApi, type InboxApi } from "./serverApi/inboxApi.ts";
import { makeMessagesApi, type MessagesApi } from "./serverApi/messagesApi.ts";
import { makePinsApi, type PinsApi } from "./serverApi/pinsApi.ts";
import { makeSavedItemsApi, type SavedItemsApi } from "./serverApi/savedItemsApi.ts";
import { makeSearchApi, type SearchApi } from "./serverApi/searchApi.ts";
import { makeSlackApi, type SlackApi } from "./serverApi/slackApi.ts";
import { makeSpacesApi, type SpacesApi } from "./serverApi/spacesApi.ts";
import { makeThreadsApi, type ThreadsApi } from "./serverApi/threadsApi.ts";
import { makeServerApiTransport } from "./serverApi/transport.ts";
import type { ServerApiOptions } from "./serverApi/types.ts";
import { makeWhiteboardCardsApi, type WhiteboardCardsApi } from "./serverApi/whiteboardCardsApi.ts";
import { makeWorkspacesApi, type WorkspacesApi } from "./serverApi/workspacesApi.ts";

export * from "./serverApi/types.ts";
export type { PinCallFailure } from "./serverApi/pinsApi.ts";
export type {
  SavedItemCallFailure,
  SavedItemsQuery,
  SaveMessageFailure,
} from "./serverApi/savedItemsApi.ts";

/**
 * The server calls the main process makes for accounts, their workspaces,
 * the members, invite links, channels, messages, Inbox, search, docs and Spaces of a
 * workspace, the live connections' checks, and joining with an invite.
 * Each carries at most one account's session token, as
 * `Authorization: Bearer`, and no cookies, so several accounts never share
 * anything.
 *
 * It takes `fetch` as a parameter: the app passes the global one, and tests
 * pass a fake server. Error values hold no token, code or response body, so
 * they are safe to log. Nothing here logs, and a request body is never put
 * in an error either: a message's text must never reach a log line.
 */
export class ServerApi extends Context.Service<
  ServerApi,
  WorkspacesApi &
    SlackApi &
    ChannelsApi &
    MessagesApi &
    ThreadsApi &
    InboxApi &
    PinsApi &
    SavedItemsApi &
    DraftsApi &
    FilesApi &
    SearchApi &
    DocsApi &
    DocMediaApi &
    WhiteboardCardsApi &
    SpacesApi &
    ConnectedAgentsApi
>()("@zeke/desktop/ServerApi") {
  /**
   * Calls the server at `serverAddress`. `scheme` is the app's link scheme:
   * the app sends `<scheme>:/` as its `Origin`, as the Electron plugin's
   * own client does, and the server trusts exactly those origins.
   */
  static readonly layer = (options: ServerApiOptions) =>
    Layer.succeed(ServerApi, makeServerApi(options));
}

const makeServerApi = (options: ServerApiOptions): ServerApi["Service"] => {
  const transport = makeServerApiTransport(options);
  return ServerApi.of({
    ...makeWorkspacesApi(transport),
    ...makeSlackApi(transport),
    ...makeChannelsApi(transport),
    ...makeMessagesApi(transport),
    ...makeThreadsApi(transport),
    ...makeInboxApi(transport),
    ...makePinsApi(transport),
    ...makeSavedItemsApi(transport),
    ...makeDraftsApi(transport),
    ...makeFilesApi(transport),
    ...makeSearchApi(transport),
    ...makeDocsApi(transport),
    ...makeDocMediaApi(transport),
    ...makeWhiteboardCardsApi(transport),
    ...makeSpacesApi(transport),
    ...makeConnectedAgentsApi(transport),
  });
};
