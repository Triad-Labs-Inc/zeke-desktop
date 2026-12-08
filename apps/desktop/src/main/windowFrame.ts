import { titleBarArgument } from "../titleBar.ts";

/**
 * The window's frame on each platform. A plain function, without Electron,
 * so tests can call it; `createWindow` in `index.ts` spreads its options.
 */

/**
 * The height of the page's title bar, which holds the traffic lights at
 * its left, in pixels. The page's own copy is `--title-bar-height` in
 * `renderer/styles.css`; change both together.
 */
export const titleBarStripHeight = 40;

/**
 * Where macOS draws the traffic lights: the top-left corner of the first
 * one, in pixels from the window's top-left corner. `x` is the title
 * bar's own side padding, so the lights line up with its edge
 * (`title-bar.tsx`); Back starts past them, at {@link trafficLightsInset}.
 * `y` centres the lights in the bar: they are 14 pixels tall on macOS 26
 * and later (12 before, where they sit one pixel higher).
 */
export const trafficLightPosition = { x: 16, y: (titleBarStripHeight - 14) / 2 } as const;

/**
 * Where the title bar's own controls start on macOS while the traffic
 * lights show, in pixels from the window's left edge: past the lights
 * (`trafficLightPosition.x` plus their 52-pixel row) with an 18-pixel gap.
 * The page's copy is `--traffic-lights-inset` in `renderer/styles.css`;
 * change both together.
 */
export const trafficLightsInset = trafficLightPosition.x + 52 + 18;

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
