import { app } from "electron";
import { Context, Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { nodeTextFile } from "../workspaces/SelectionFile.ts";
import {
  LoginItem,
  MacOptions,
  MacOptionsFile,
  MacOptionsListener,
  type MacOptionsSetup,
} from "./MacOptions.ts";
import { encodeMacOptionsView, makeMacOptionsIpcHandlers } from "./macOptionsIpc.ts";

/**
 * The Electron side of "On this Mac": macOS's login item and the window.
 * Tests provide their own login item and listener instead.
 */

/**
 * Electron's login item calls. `MacOptions` calls them only in the
 * installed app on macOS. A call that throws counts as refused: the value
 * read back tells the window what macOS did.
 */
const electronLoginItem = Layer.succeed(
  LoginItem,
  LoginItem.of({
    read: Effect.sync(() => {
      try {
        return app.getLoginItemSettings().openAtLogin;
      } catch {
        return false;
      }
    }),
    set: (openAtLogin) =>
      Effect.sync(() => {
        try {
          app.setLoginItemSettings({ openAtLogin });
        } catch {
          // Read back by `MacOptions`, which shows the notice.
        }
      }),
  }),
);

/** Sends every new view to the app's windows, and says so to `followers`. */
const electronMacOptionsListener = (appPageUrl: string, followers: ReadonlySet<() => void>) =>
  Layer.succeed(
    MacOptionsListener,
    MacOptionsListener.of({
      changed: (view) =>
        Effect.sync(() => {
          for (const follower of followers) follower();
        }).pipe(
          Effect.andThen(
            sendToAppWindows(appPageUrl, IpcChannel.macOptionsChanged, encodeMacOptionsView(view)),
          ),
        ),
    }),
  );

/** The file at `filePath`, in the app's user-data folder. */
const nodeMacOptionsFile = (filePath: string) =>
  Layer.succeed(MacOptionsFile, MacOptionsFile.of(nodeTextFile(filePath)));

/**
 * Reads the remembered options, apart from the other services, so the
 * window's close knows them from its first close and never waits for a
 * Keychain prompt. It lives as long as the scope it is started in.
 * Returns the window's handlers, `isKeepRunningOn`, which the window's
 * `close` event asks synchronously, and the Mission Control setting, for
 * `followMissionControl`.
 */
export const startMacOptions = (appPageUrl: string, filePath: string, setup: MacOptionsSetup) =>
  Effect.gen(function* () {
    const followers = new Set<() => void>();
    const macOptions = Context.get(
      yield* Layer.build(
        MacOptions.layer(setup).pipe(
          Layer.provide([
            electronLoginItem,
            nodeMacOptionsFile(filePath),
            electronMacOptionsListener(appPageUrl, followers),
          ]),
        ),
      ),
      MacOptions,
    );
    return {
      handlers: yield* makeMacOptionsIpcHandlers.pipe(
        Effect.provideService(MacOptions, macOptions),
      ),
      isKeepRunningOn: () => Effect.runSync(macOptions.keepRunning),
      missionControlScene: {
        isOn: () => Effect.runSync(macOptions.missionControlScene),
        follow: (listener: () => void) => {
          followers.add(listener);
          return () => {
            followers.delete(listener);
          };
        },
      },
    };
  });
