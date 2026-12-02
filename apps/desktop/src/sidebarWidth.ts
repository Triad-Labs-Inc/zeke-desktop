/**
 * The sidebar's width: 300 pixels until the person drags its edge, within
 * 240 to 360. It is remembered per computer, in the main process's
 * `window.json` (`src/main/windowLayout`), and travels to the page as a
 * command-line argument (`webPreferences.additionalArguments`), like the
 * title bar (`titleBar.ts`), so the first paint already has it. The page
 * tells the main process a new width with `setSidebarWidth`.
 *
 * No imports, so the sandboxed preload bundles nothing else with it.
 */

/** The narrowest the sidebar can be dragged. */
export const sidebarMinWidth = 240;

/** The widest the sidebar can be dragged. */
export const sidebarMaxWidth = 360;

/** The sidebar's width until the person drags it. */
export const sidebarDefaultWidth = 300;

/**
 * `width` rounded to a whole pixel and held within
 * {@link sidebarMinWidth} and {@link sidebarMaxWidth}; anything that is
 * not a finite number is the default.
 */
export const clampSidebarWidth = (width: number): number =>
  Number.isFinite(width)
    ? Math.min(sidebarMaxWidth, Math.max(sidebarMinWidth, Math.round(width)))
    : sidebarDefaultWidth;

const sidebarWidthFlag = "--zeke-sidebar-width=";

/**
 * The argument the main process adds to the page's `process.argv`, for a
 * width `WindowLayout` already holds within the limits. It is fixed when
 * the window opens: a page that reloads starts at that width again, which
 * only a development run can do.
 */
export const sidebarWidthArgument = (width: number) => `${sidebarWidthFlag}${width}`;

/** The width named in `argv`, held within the limits; missing or unreadable is the default. */
export const sidebarWidthFromArguments = (argv: ReadonlyArray<string>): number => {
  const argument = argv.find((value) => value.startsWith(sidebarWidthFlag));
  if (argument === undefined) {
    return sidebarDefaultWidth;
  }
  const text = argument.slice(sidebarWidthFlag.length);
  return /^\d{1,4}$/.test(text) ? clampSidebarWidth(Number(text)) : sidebarDefaultWidth;
};
