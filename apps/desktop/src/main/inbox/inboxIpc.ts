import {
  AccountId,
  InboxFilter,
  InboxItemTarget,
  InboxView,
  type InboxViewEncoded,
  MarkInboxItemReadRequest,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { Inbox } from "./Inbox.ts";

/**
 * The main process's answers to the window's Inbox calls, without
 * Electron: `index.ts` registers each with `ipcMain.handle` (for the app's
 * own page only, `answerWindowCalls`), and tests call them directly. The
 * window is not trusted: its arguments are decoded first, and a bad one
 * changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeInboxView = Schema.encodeSync(InboxView);

const Workspace = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });
const decodeWorkspace = Schema.decodeUnknownOption(Workspace);
const decodeFilter = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, filter: InboxFilter }),
);
const decodeUnreadsOnly = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, unreadsOnly: Schema.Boolean }),
);
const decodeMarkRead = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, request: MarkInboxItemReadRequest }),
);
const decodeOpen = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, target: InboxItemTarget }),
);

export interface InboxIpcHandlers {
  readonly [IpcChannel.getInbox]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.refreshInbox]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.setInboxFilter]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.setInboxUnreadsOnly]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.loadMoreInbox]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.markInboxItemRead]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.markAllInboxRead]: (input: unknown) => Effect.Effect<InboxViewEncoded>;
  readonly [IpcChannel.openInboxItem]: (input: unknown) => Effect.Effect<void>;
}

const notValid = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export const makeInboxIpcHandlers = Effect.gen(function* () {
  const inbox = yield* Inbox;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(inbox.view), Effect.map(encodeInboxView));

  /** Answers the view after `act` on a decoded workspace call, or after saying it was not valid. */
  const onWorkspace = <A extends Schema.Struct.Type<typeof Workspace.fields>>(
    request: Option.Option<A>,
    what: string,
    act: (request: A) => Effect.Effect<void>,
  ) => answer(Option.isSome(request) ? act(request.value) : notValid(what));

  const handlers: InboxIpcHandlers = {
    [IpcChannel.getInbox]: () => answer(Effect.void),
    [IpcChannel.refreshInbox]: (input) =>
      onWorkspace(decodeWorkspace(input), "an Inbox refresh", (request) =>
        inbox.refresh(request.accountId, request.workspaceId),
      ),
    [IpcChannel.setInboxFilter]: (input) =>
      onWorkspace(decodeFilter(input), "an Inbox filter", (request) =>
        inbox.setFilter(request.accountId, request.workspaceId, request.filter),
      ),
    [IpcChannel.setInboxUnreadsOnly]: (input) =>
      onWorkspace(decodeUnreadsOnly(input), "an Inbox Unreads switch", (request) =>
        inbox.setUnreadsOnly(request.accountId, request.workspaceId, request.unreadsOnly),
      ),
    [IpcChannel.loadMoreInbox]: (input) =>
      onWorkspace(decodeWorkspace(input), "an Inbox page request", (request) =>
        inbox.loadMore(request.accountId, request.workspaceId),
      ),
    [IpcChannel.markInboxItemRead]: (input) =>
      onWorkspace(decodeMarkRead(input), "an Inbox item to mark read", (request) =>
        inbox.markItemRead(request.accountId, request.workspaceId, request.request),
      ),
    [IpcChannel.markAllInboxRead]: (input) =>
      onWorkspace(decodeWorkspace(input), "an Inbox to mark read", (request) =>
        inbox.markAllRead(request.accountId, request.workspaceId),
      ),
    [IpcChannel.openInboxItem]: (input) => {
      const request = decodeOpen(input);
      if (Option.isNone(request)) {
        return notValid("an Inbox item to open");
      }
      const { accountId, workspaceId, target } = request.value;
      return inbox.openItem(
        { accountId, workspaceId, channelId: target.channelId },
        { parentMessageId: target.parentMessageId, messageId: target.messageId },
      );
    },
  };
  return handlers;
});
