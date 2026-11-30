import { Context, Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { nodeTextFile } from "../workspaces/SelectionFile.ts";
import {
  ComposerChoices,
  ComposerChoicesFile,
  ComposerChoicesListener,
} from "./ComposerChoices.ts";
import { encodeComposerChoicesView, makeComposerChoicesIpcHandlers } from "./composerChoicesIpc.ts";

/**
 * The Electron side of the message box's choices: only the window, reached
 * through `appWindows.ts`. Tests provide their own listener instead.
 */

/** Sends every new view to the app's windows. */
const electronComposerChoicesListener = (appPageUrl: string) =>
  Layer.succeed(
    ComposerChoicesListener,
    ComposerChoicesListener.of({
      changed: (view) =>
        sendToAppWindows(
          appPageUrl,
          IpcChannel.composerChoicesChanged,
          encodeComposerChoicesView(view),
        ),
    }),
  );

/**
 * Reads the remembered choices, apart from the other services, so the
 * window has them at once and they never wait for a Keychain prompt. It
 * lives as long as the scope it is started in. Returns the window's
 * handlers, and the service, which the messages' handlers count reactions
 * with.
 */
export const startComposerChoices = (appPageUrl: string, filePath: string) =>
  Effect.gen(function* () {
    const composerChoices = Context.get(
      yield* Layer.build(
        ComposerChoices.layer.pipe(
          Layer.provide([
            Layer.succeed(ComposerChoicesFile, ComposerChoicesFile.of(nodeTextFile(filePath))),
            electronComposerChoicesListener(appPageUrl),
          ]),
        ),
      ),
      ComposerChoices,
    );
    const handlers = yield* makeComposerChoicesIpcHandlers.pipe(
      Effect.provideService(ComposerChoices, composerChoices),
    );
    return { handlers, composerChoices };
  });
