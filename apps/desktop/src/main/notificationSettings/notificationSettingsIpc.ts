import {
  notificationSettingsFields,
  NotificationSettingsView,
  type NotificationSettingsViewEncoded,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type NotificationSettingsChannel } from "../../ipc.ts";
import { NotificationSettings } from "./NotificationSettings.ts";

/**
 * The main process's answers to the window's requests about the accounts'
 * notification settings, without Electron: `index.ts` registers each with
 * `ipcMain.handle`, and tests call them directly. Every answer is the
 * encoded `NotificationSettingsView`. What the window sends is decoded
 * first; anything else changes nothing, and is never logged.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeNotificationSettingsView = Schema.encodeSync(NotificationSettingsView);

// Every field, always: the window is of this very version, so a save
// without one (reactions to my messages) is not valid here.
const decodeSave = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: Schema.String,
    settings: Schema.Struct(notificationSettingsFields),
  }),
);

const decodeReload = Schema.decodeUnknownOption(Schema.Struct({ accountId: Schema.String }));

export type NotificationSettingsIpcHandlers = Record<
  NotificationSettingsChannel,
  (input: unknown) => Effect.Effect<NotificationSettingsViewEncoded>
>;

export const makeNotificationSettingsIpcHandlers = Effect.gen(function* () {
  const settings = yield* NotificationSettings;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(settings.view), Effect.map(encodeNotificationSettingsView));

  const save = (input: unknown) => {
    const request = decodeSave(input);
    return Option.isSome(request)
      ? settings.save(request.value.accountId, request.value.settings)
      : Effect.logWarning(
          "The window sent notification settings that are not valid; nothing was done.",
        );
  };

  const reload = (input: unknown) => {
    const request = decodeReload(input);
    return Option.isSome(request)
      ? settings.tryAgain(request.value.accountId)
      : Effect.logWarning(
          "The window asked to reload settings that are not valid; nothing was done.",
        );
  };

  const handlers: NotificationSettingsIpcHandlers = {
    // Whatever the window sent is ignored.
    [IpcChannel.getNotificationSettings]: () => answer(Effect.void),
    [IpcChannel.saveNotificationSettings]: (input) => answer(save(input)),
    [IpcChannel.reloadNotificationSettings]: (input) => answer(reload(input)),
  };
  return handlers;
});
