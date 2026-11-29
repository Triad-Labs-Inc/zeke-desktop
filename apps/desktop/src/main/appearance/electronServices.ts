import type { ThemeChoice } from "@zeke/shared";
import { Menu, nativeTheme } from "electron";
import { Context, Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { themeMenuItemId } from "../appMenu.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { nodeTextFile } from "../workspaces/SelectionFile.ts";
import { Appearance, AppearanceFile, AppearanceListener, SystemTheme } from "./Appearance.ts";
import { encodeAppearanceView, makeAppearanceIpcHandlers } from "./appearanceIpc.ts";

/**
 * The Electron side of the theme: `nativeTheme`, the application menu and
 * the window. Tests provide their own system theme and listener instead.
 */

/**
 * Electron's `themeSource`: Chromium answers `prefers-color-scheme` with
 * it, and the native menus, scrollbars and form controls follow it.
 * `"system"` is Electron's own following of the operating system.
 */
const electronSystemTheme = Layer.succeed(
  SystemTheme,
  SystemTheme.of({
    set: (theme) =>
      Effect.sync(() => {
        nativeTheme.themeSource = theme;
      }),
  }),
);

/**
 * Sends every new view to the app's windows and checks the matching item
 * in the menu, for a choice made in the window. A development run keeps
 * Electron's default menu, which has no theme items: nothing to check.
 */
const electronAppearanceListener = (appPageUrl: string) =>
  Layer.succeed(
    AppearanceListener,
    AppearanceListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.appearanceChanged, encodeAppearanceView(view)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const item = Menu.getApplicationMenu()?.getMenuItemById(themeMenuItemId[view.theme]);
              if (item) {
                item.checked = true;
              }
            }),
          ),
        ),
    }),
  );

/** The file at `filePath`, in the app's user-data folder. */
const nodeAppearanceFile = (filePath: string) =>
  Layer.succeed(AppearanceFile, AppearanceFile.of(nodeTextFile(filePath)));

/**
 * Reads the remembered theme and applies it, apart from the other
 * services, so it is set before the window is created (no flash of the
 * other theme) and never waits for a Keychain prompt. It lives as long as
 * the scope it is started in. Returns the window's handlers and what the
 * menu's theme items need.
 */
export const startAppearance = (appPageUrl: string, filePath: string) =>
  Effect.gen(function* () {
    const appearance = Context.get(
      yield* Layer.build(
        Appearance.layer.pipe(
          Layer.provide([
            electronSystemTheme,
            nodeAppearanceFile(filePath),
            electronAppearanceListener(appPageUrl),
          ]),
        ),
      ),
      Appearance,
    );
    return {
      handlers: yield* makeAppearanceIpcHandlers.pipe(
        Effect.provideService(Appearance, appearance),
      ),
      menu: {
        chosen: (yield* appearance.view).theme,
        choose: (theme: ThemeChoice) => {
          Effect.runFork(appearance.choose(theme));
        },
      },
    };
  });
