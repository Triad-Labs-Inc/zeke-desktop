import { titleBarArgument } from "../titleBar.ts";

/**
 * The window's frame on each platform. A plain function, without Electron,
 * so tests can call it; `createWindow` in `index.ts` spreads its options.
 */

/**
 * The height of the strip the page leaves at the top of the rail and the
 * sidebar for the traffic lights, in pixels. The page's own copy is
 * `--title-bar-height` in `renderer/styles.css`; change both together.
 */
export const titleBarStripHeight = 28;

/**
 * Where macOS draws the traffic lights: the top-left corner of the first
 * one, in pixels from the window's top-left corner. `x` lines the first
 * light up with the left edge of the Zeke mark in the rail below it. `y`
 * centres the lights in the strip: they are 14 pixels tall on macOS 26
 * and later (12 before, where they sit one pixel higher).
 */
export const trafficLightPosition = { x: 14, y: (titleBarStripHeight - 14) / 2 } as const;

export interface WindowFrame {
  /** Spread into the `BrowserWindow` options. */
  readonly windowOptions: {
    readonly titleBarStyle?: "hidden";
    readonly trafficLightPosition?: { readonly x: number; readonly y: number };
  };
  /** Spread into the window's `webPreferences`. */
  readonly webPreferences: { readonly additionalArguments?: Array<string> };
}

/**
 * macOS hides the native title bar, so the app's columns reach the top of
 * the window, and tells the page so (see `titleBar.ts`). Every other
 * platform keeps the system's frame and adds nothing: the window there is
 * exactly what it was before the inset title bar existed.
 */
export const windowFrameFor = (platform: NodeJS.Platform): WindowFrame =>
  platform === "darwin"
    ? {
        windowOptions: { titleBarStyle: "hidden", trafficLightPosition },
        webPreferences: { additionalArguments: [titleBarArgument("inset")] },
      }
    : { windowOptions: {}, webPreferences: {} };
