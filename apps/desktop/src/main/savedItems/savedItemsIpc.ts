import {
  AccountId,
  ChannelId,
  MessageId,
  SavedItem,
  SavedItemId,
  SavedItemStatus,
  SavedItemsView,
  type SavedItemsViewEncoded,
  SavedReminderAt,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import type {
  SavedItemAnswer,
  SavedItemEncoded,
  SavedItemUpdateAnswer,
} from "../../savedItemsIpc.ts";
import { SavedItems, savedItemsNotices } from "./SavedItems.ts";

/**
 * The main process's answers to the window's calls on saved messages,
 * without Electron: `index.ts` registers each with `ipcMain.handle` (for
 * the app's own page only, `answerWindowCalls`), and tests call them
 * directly. The window is not trusted: its arguments are decoded first,
 * and a bad one changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeSavedItemsView = Schema.encodeSync(SavedItemsView);
const encodeSavedItem = Schema.encodeSync(SavedItem);

const Workspace = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });
const decodeWorkspace = Schema.decodeUnknownOption(Workspace);
const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, status: SavedItemStatus }),
);
const decodeRemindersOnly = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, remindersOnly: Schema.Boolean }),
);
const decodeSave = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace.fields,
    channelId: ChannelId,
    messageId: MessageId,
    remindAt: Schema.optionalKey(Schema.NullOr(SavedReminderAt)),
  }),
);
const decodeUnsave = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, channelId: ChannelId, messageId: MessageId }),
);
const decodeUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace.fields,
    savedItemId: SavedItemId,
    update: Schema.Struct({
      status: Schema.optionalKey(SavedItemStatus),
      remindAt: Schema.optionalKey(Schema.NullOr(SavedReminderAt)),
    }),
  }),
);
const decodeItem = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, savedItemId: SavedItemId }),
);
const decodeOpen = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace.fields,
    target: Schema.Struct({
      channelId: ChannelId,
      parentMessageId: Schema.NullOr(MessageId),
      messageId: Schema.NullOr(MessageId),
    }),
  }),
);

export interface SavedItemsIpcHandlers {
  readonly [IpcChannel.getSavedItems]: (input: unknown) => Effect.Effect<SavedItemsViewEncoded>;
  readonly [IpcChannel.refreshSavedItems]: (input: unknown) => Effect.Effect<SavedItemsViewEncoded>;
  readonly [IpcChannel.setSavedItemsStatus]: (
    input: unknown,
  ) => Effect.Effect<SavedItemsViewEncoded>;
  readonly [IpcChannel.setSavedItemsRemindersOnly]: (
    input: unknown,
  ) => Effect.Effect<SavedItemsViewEncoded>;
  readonly [IpcChannel.loadMoreSavedItems]: (
    input: unknown,
  ) => Effect.Effect<SavedItemsViewEncoded>;
  readonly [IpcChannel.saveMessage]: (input: unknown) => Effect.Effect<SavedItemAnswer>;
  readonly [IpcChannel.unsaveMessage]: (input: unknown) => Effect.Effect<SavedItemAnswer>;
  readonly [IpcChannel.updateSavedItem]: (input: unknown) => Effect.Effect<SavedItemUpdateAnswer>;
  readonly [IpcChannel.findSavedItem]: (input: unknown) => Effect.Effect<SavedItemEncoded | null>;
  readonly [IpcChannel.deleteSavedItem]: (input: unknown) => Effect.Effect<SavedItemAnswer>;
  readonly [IpcChannel.openSavedItem]: (input: unknown) => Effect.Effect<void>;
}

const notValid = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

const refused = (what: string, message: string) =>
  notValid(what).pipe(Effect.as({ ok: false, message } as const));

export const makeSavedItemsIpcHandlers = Effect.gen(function* () {
  const saved = yield* SavedItems;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(saved.view), Effect.map(encodeSavedItemsView));

  /** Answers the view after `act` on a decoded workspace call, or after saying it was not valid. */
  const onWorkspace = <A extends Schema.Struct.Type<typeof Workspace.fields>>(
    request: Option.Option<A>,
    what: string,
    act: (request: A) => Effect.Effect<void>,
  ) => answer(Option.isSome(request) ? act(request.value) : notValid(what));

  const handlers: SavedItemsIpcHandlers = {
    [IpcChannel.getSavedItems]: () => answer(Effect.void),
    [IpcChannel.refreshSavedItems]: (input) =>
      onWorkspace(decodeWorkspace(input), "a saved messages refresh", (request) =>
        saved.refresh(request.accountId, request.workspaceId),
      ),
    [IpcChannel.setSavedItemsStatus]: (input) =>
      onWorkspace(decodeStatus(input), "a saved messages tab", (request) =>
        saved.setStatus(request.accountId, request.workspaceId, request.status),
      ),
    [IpcChannel.setSavedItemsRemindersOnly]: (input) =>
      onWorkspace(decodeRemindersOnly(input), "a saved messages Reminders switch", (request) =>
        saved.setRemindersOnly(request.accountId, request.workspaceId, request.remindersOnly),
      ),
    [IpcChannel.loadMoreSavedItems]: (input) =>
      onWorkspace(decodeWorkspace(input), "a saved messages page request", (request) =>
        saved.loadMore(request.accountId, request.workspaceId),
      ),
    [IpcChannel.saveMessage]: (input) => {
      const request = decodeSave(input);
      if (Option.isNone(request)) {
        return refused("a message to save", savedItemsNotices.notSaved);
      }
      const { accountId, workspaceId, channelId, messageId, remindAt } = request.value;
      return saved.saveMessage({ accountId, workspaceId, channelId }, messageId, remindAt);
    },
    [IpcChannel.unsaveMessage]: (input) => {
      const request = decodeUnsave(input);
      if (Option.isNone(request)) {
        return refused("a message to unsave", savedItemsNotices.notUnsaved);
      }
      const { accountId, workspaceId, channelId, messageId } = request.value;
      return saved.unsaveMessage({ accountId, workspaceId, channelId }, messageId);
    },
    [IpcChannel.updateSavedItem]: (input) => {
      const request = decodeUpdate(input);
      if (
        Option.isNone(request) ||
        (request.value.update.status === undefined && request.value.update.remindAt === undefined)
      ) {
        return refused("a saved message change", savedItemsNotices.notChanged);
      }
      const { accountId, workspaceId, savedItemId, update } = request.value;
      return Effect.map(saved.updateItem(accountId, workspaceId, savedItemId, update), (changed) =>
        changed.ok ? { ok: true, item: encodeSavedItem(changed.item) } : changed,
      );
    },
    [IpcChannel.findSavedItem]: (input) => {
      const request = decodeItem(input);
      if (Option.isNone(request)) {
        return Effect.as(notValid("a saved message to look up"), null);
      }
      const { accountId, workspaceId, savedItemId } = request.value;
      return Effect.map(saved.findItem(accountId, workspaceId, savedItemId), (item) =>
        item === undefined ? null : encodeSavedItem(item),
      );
    },
    [IpcChannel.deleteSavedItem]: (input) => {
      const request = decodeItem(input);
      if (Option.isNone(request)) {
        return refused("a saved message to remove", savedItemsNotices.notUnsaved);
      }
      const { accountId, workspaceId, savedItemId } = request.value;
      return saved.deleteItem(accountId, workspaceId, savedItemId);
    },
    [IpcChannel.openSavedItem]: (input) => {
      const request = decodeOpen(input);
      if (Option.isNone(request)) {
        return notValid("a saved message to open");
      }
      const { accountId, workspaceId, target } = request.value;
      return saved.openItem(
        { accountId, workspaceId, channelId: target.channelId },
        { parentMessageId: target.parentMessageId, messageId: target.messageId },
      );
    },
  };
  return handlers;
});
