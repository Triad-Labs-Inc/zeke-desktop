import { UpdatesView, type UpdatesViewEncoded } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { IpcChannel, type UpdatesChannel } from "../../ipc.ts";
import { Updates } from "./Updates.ts";

/**
 * The main process's answers to the window's requests about updates,
 * without Electron, like `joinIpc.ts`. The window takes no argument here:
 * it can only read the view and ask to restart into an update that is
 * ready. Every answer is the encoded `UpdatesView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeUpdatesView = Schema.encodeSync(UpdatesView);

export type UpdatesIpcHandlers = Record<
  UpdatesChannel,
  (input: unknown) => Effect.Effect<UpdatesViewEncoded>
>;

export const makeUpdatesIpcHandlers = Effect.gen(function* () {
  const updates = yield* Updates;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(updates.view), Effect.map(encodeUpdatesView));

  const handlers: UpdatesIpcHandlers = {
    [IpcChannel.getUpdates]: () => answer(Effect.void),
    [IpcChannel.installUpdate]: () => answer(updates.installUpdate),
  };
  return handlers;
});
