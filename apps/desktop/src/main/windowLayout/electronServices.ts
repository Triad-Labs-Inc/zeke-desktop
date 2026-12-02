import { type BrowserWindow, type Display, screen } from "electron";
import { Context, Effect, Layer } from "effect";
import { sidebarWidthArgument } from "../../sidebarWidth.ts";
import { nodeTextFile } from "../workspaces/SelectionFile.ts";
import { type DisplayArea, initialWindowBounds, windowMinimumSize } from "./windowBounds.ts";
import { WindowLayout, WindowLayoutFile } from "./WindowLayout.ts";
import { makeWindowLayoutIpcHandlers } from "./windowLayoutIpc.ts";

/**
 * The Electron side of the window's layout: the displays (`screen`) and
 * the window's own moves and resizes. Tests check the rules
 * (`windowBounds.ts`) and the file (`WindowLayout.ts`) without it.
 */

/** How long the window must stay still before its bounds are written. */
const boundsWriteDelayMillis = 500;

const displayArea = (display: Display): DisplayArea => ({
  id: display.id,
  workArea: display.workArea,
});

/**
 * Reads the remembered layout, apart from the other services, so the
 * window opens with it and never waits for a Keychain prompt. It lives as
 * long as the scope it is started in. Returns the window's handlers,
 * `windowOptions`, the bounds and page argument a new window opens with,
 * and `follow`, which remembers a window's bounds as it moves.
 */
export const startWindowLayout = (filePath: string) =>
  Effect.gen(function* () {
    const windowLayout = Context.get(
      yield* Layer.build(
        WindowLayout.layer.pipe(
          Layer.provide(
            Layer.succeed(WindowLayoutFile, WindowLayoutFile.of(nodeTextFile(filePath))),
          ),
        ),
      ),
      WindowLayout,
    );
    const handlers = yield* makeWindowLayoutIpcHandlers.pipe(
      Effect.provideService(WindowLayout, windowLayout),
    );

    /**
     * What a new window opens with: its bounds and minimum size, spread
     * into the `BrowserWindow` options, and the sidebar's width for its
     * page's `additionalArguments`.
     */
    const windowOptions = () => {
      const layout = Effect.runSync(windowLayout.layout);
      return {
        sizeAndPlace: {
          ...initialWindowBounds({
            saved: layout.bounds,
            displays: screen.getAllDisplays().map(displayArea),
            primary: displayArea(screen.getPrimaryDisplay()),
            minimum: windowMinimumSize,
          }),
          minWidth: windowMinimumSize.width,
          minHeight: windowMinimumSize.height,
        },
        pageArgument: sidebarWidthArgument(layout.sidebarWidth),
      };
    };

    /**
     * Remembers `window`'s bounds and their display, once it has been
     * still for a moment, and at once when it closes: only while it is an
     * ordinary window, not minimised, maximised (zoomed) or full screen,
     * so what is kept is always a size the person had on screen. A window
     * that fills the screen may count as zoomed on macOS; it then keeps
     * what was remembered before (or nothing, and fills it again).
     */
    const follow = (window: BrowserWindow) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remember = () => {
        clearTimeout(timer);
        timer = undefined;
        if (
          window.isDestroyed() ||
          window.isMinimized() ||
          window.isMaximized() ||
          window.isFullScreen()
        ) {
          return;
        }
        const bounds = window.getBounds();
        if (bounds.width < 1 || bounds.height < 1) {
          return;
        }
        const display = screen.getDisplayMatching(bounds);
        Effect.runFork(windowLayout.rememberBounds({ ...bounds, displayId: display.id }));
      };
      const rememberSoon = () => {
        clearTimeout(timer);
        timer = setTimeout(remember, boundsWriteDelayMillis);
      };
      window.on("resize", rememberSoon);
      window.on("move", rememberSoon);
      window.on("close", remember);
    };

    return { handlers, windowOptions, follow };
  });

/** What `startWindowLayout` gives: the window's handlers, `windowOptions` and `follow`. */
export type WindowLayoutStarted = Effect.Success<ReturnType<typeof startWindowLayout>>;
