/**
 * Which title bar the window has, as the main process tells the page.
 *
 * `inset`: macOS, where the native title bar is hidden and the traffic
 * lights sit on the app's own surface, over a strip the page leaves for
 * them. `native`: every other platform, with the system's own frame.
 *
 * It travels as a command-line argument (`webPreferences.additionalArguments`),
 * which the preload reads from `process.argv`, so the page knows it before
 * its first paint. An IPC answer would come a frame late and shift the
 * layout. No imports, so the sandboxed preload bundles nothing else with it.
 */
export type TitleBar = "inset" | "native";

const titleBarFlag = "--zeke-title-bar=";

/** The argument the main process adds to the page's `process.argv`. */
export const titleBarArgument = (titleBar: TitleBar) => `${titleBarFlag}${titleBar}`;

/** The title bar named in `argv`. Anything missing or unknown reads as `native`. */
export const titleBarFromArguments = (argv: ReadonlyArray<string>): TitleBar =>
  argv.includes(titleBarArgument("inset")) ? "inset" : "native";
