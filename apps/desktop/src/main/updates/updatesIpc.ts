import { UpdatesView, type UpdatesViewEncoded } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type UpdatesChannel } from "../../ipc.ts";
import { Updates } from "./Updates.ts";

/**
 * The main process's answers to the window's requests about updates,
 * without Electron, like `joinIpc.ts`. The window can read the view, check
 * now, download the version available, turn automatic downloads on or off
 * and restart into an update that is ready. Only the setting takes an
 * argument, one boolean, decoded first: anything else changes nothing and
 * is never logged. Every other call ignores what the window passes. Every
 * answer is the encoded `UpdatesView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeUpdatesView = Schema.encodeSync(UpdatesView);

const decodeSetAutomaticDownloads = Schema.decodeUnknownOption(
  Schema.Struct({ on: Schema.Boolean }),
);

export type UpdatesIpcHandlers = Record<
  UpdatesChannel,
  (input: unknown) => Effect.Effect<UpdatesViewEncoded>
>;

export const makeUpdatesIpcHandlers = Effect.gen(function* () {
  const updates = yield* Updates;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(updates.view), Effect.map(encodeUpdatesView));

  const setAutomaticDownloads = (input: unknown) => {
    const request = decodeSetAutomaticDownloads(input);
    return Option.isSome(request)
      ? updates.setAutomaticDownloads(request.value.on)
      : Effect.logWarning("The window sent an update setting that is not valid; nothing was done.");
  };

  const handlers: UpdatesIpcHandlers = {
    [IpcChannel.getUpdates]: () => answer(Effect.void),
    [IpcChannel.checkForUpdates]: () => answer(updates.checkNow),
    [IpcChannel.downloadUpdate]: () => answer(updates.downloadAvailable),
    [IpcChannel.setAutomaticDownloads]: (input) => answer(setAutomaticDownloads(input)),
    [IpcChannel.installUpdate]: () => answer(updates.installUpdate),
  };
  return handlers;
});
