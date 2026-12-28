import type { FontChoice, ThemeChoice } from "@zeke/shared";
import { Menu, nativeTheme } from "electron";
import { Context, Effect, Layer } from "effect";
import { fontArgument } from "../../fontChoice.ts";
import { IpcChannel } from "../../ipc.ts";
import { fontMenuItemId, themeMenuItemId } from "../appMenu.ts";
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
 * Sends every new view to the app's windows and checks the matching items
 * in the menu, for a choice made in the window. A development run keeps
 * Electron's default menu, which has none of these items: nothing to check.
 */
const electronAppearanceListener = (appPageUrl: string) =>
  Layer.succeed(
    AppearanceListener,
    AppearanceListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.appearanceChanged, encodeAppearanceView(view)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const menu = Menu.getApplicationMenu();
              for (const id of [themeMenuItemId[view.theme], fontMenuItemId[view.font]]) {
                const item = menu?.getMenuItemById(id);
                if (item) {
                  item.checked = true;
                }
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
 * Reads the remembered theme and font and applies the theme, apart from the other
 * services, so it is set before the window is created (no flash of the
 * other theme) and never waits for a Keychain prompt. It lives as long as
 * the scope it is started in. Returns the window's handlers, `pageArgument`,
 * the font for a new window's page, and `menus`, what the menu's theme and
 * font items need; both as chosen by the time they are called.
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
    const chosen = () => Effect.runSync(appearance.view);
    return {
      handlers: yield* makeAppearanceIpcHandlers.pipe(
        Effect.provideService(Appearance, appearance),
      ),
      pageArgument: () => fontArgument(chosen().font),
      menus: () => ({
        theme: {
          chosen: chosen().theme,
          choose: (theme: ThemeChoice) => {
            Effect.runFork(appearance.choose(theme));
          },
        },
        font: {
          chosen: chosen().font,
          choose: (font: FontChoice) => {
            Effect.runFork(appearance.chooseFont(font));
          },
        },
      }),
    };
  });
