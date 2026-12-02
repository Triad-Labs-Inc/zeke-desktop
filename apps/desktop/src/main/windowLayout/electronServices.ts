import { type BrowserWindow, type Display, screen } from "electron";
import { Context, Effect, Layer } from "effect";
import { sidebarWidthArgument } from "../../sidebarWidth.ts";
import { nodeTextFile } from "../workspaces/SelectionFile.ts";
import { type DisplayArea, initialWindowBounds, type MinimumSize } from "./windowBounds.ts";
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

    /** The bounds a new window opens with, and the sidebar's width for its page. */
    const windowOptions = (minimum: MinimumSize) => {
      const layout = Effect.runSync(windowLayout.layout);
      return {
        bounds: initialWindowBounds({
          saved: layout.bounds,
          displays: screen.getAllDisplays().map(displayArea),
          primary: displayArea(screen.getPrimaryDisplay()),
          minimum,
        }),
        pageArgument: sidebarWidthArgument(layout.sidebarWidth),
      };
    };

    /**
     * Remembers `window`'s normal bounds (its size out of full screen or
     * maximised) and their display, once it has been still for a moment,
     * and at once when it closes.
     */
    const follow = (window: BrowserWindow) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remember = () => {
        clearTimeout(timer);
        timer = undefined;
        if (window.isDestroyed() || window.isMinimized()) {
          return;
        }
        const bounds = window.getNormalBounds();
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
