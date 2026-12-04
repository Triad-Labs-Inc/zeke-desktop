import { WorkspaceStorageView, type WorkspaceStorageViewEncoded } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type WorkspaceStorageChannel } from "../../ipc.ts";
import { WorkspaceStorage } from "./WorkspaceStorage.ts";

/**
 * The main process's answers to the window's storage requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests
 * call them directly. The window is not trusted: every argument is
 * decoded before use, and a bad one changes nothing. Every answer is the
 * encoded `WorkspaceStorageView`.
 */

export const encodeWorkspaceStorageView = Schema.encodeSync(WorkspaceStorageView);

const decodeShown = Schema.decodeUnknownOption(Schema.Struct({ shown: Schema.Boolean }));

export type WorkspaceStorageIpcHandlers = Record<
  WorkspaceStorageChannel,
  (input: unknown) => Effect.Effect<WorkspaceStorageViewEncoded>
>;

export const makeWorkspaceStorageIpcHandlers = Effect.gen(function* () {
  const storage = yield* WorkspaceStorage;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(storage.view), Effect.map(encodeWorkspaceStorageView));

  const handlers: WorkspaceStorageIpcHandlers = {
    [IpcChannel.getWorkspaceStorage]: () => answer(Effect.void),
    [IpcChannel.refreshWorkspaceStorage]: () => answer(storage.refresh),
    [IpcChannel.showWorkspaceStorage]: (input) => {
      const request = decodeShown(input);
      return answer(
        Option.isSome(request)
          ? storage.show(request.value.shown)
          : Effect.logWarning("The window sent a page report that is not valid; nothing was done."),
      );
    },
    // No argument: the main process opens its one address, whatever the window says.
    [IpcChannel.contactZekeAboutStorage]: () => answer(storage.contactZeke),
  };
  return handlers;
});
