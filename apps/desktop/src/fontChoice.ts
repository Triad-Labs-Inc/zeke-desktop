import type { FontChoice } from "@zeke/shared";

/**
 * The chosen font travels to the page as a command-line argument
 * (`webPreferences.additionalArguments`), like the sidebar's width
 * (`sidebarWidth.ts`), so the first paint already has it. A later choice
 * arrives with the `AppearanceView` (`renderer/lib/chosenFont.ts`).
 *
 * Only a type is imported, so the sandboxed preload bundles nothing else with it.
 */

/** Every font the person can choose, in the order the lists show them. */
export const fontChoices: ReadonlyArray<FontChoice> = ["default", "opendyslexic", "mono"];

/** What each font is called, in Settings, the account menu and the View menu. */
export const fontLabels: Record<FontChoice, string> = {
  default: "Default",
  opendyslexic: "OpenDyslexic",
  mono: "Mono",
};

const fontFlag = "--zeke-font=";

/** The argument the main process adds to the page's `process.argv`. */
export const fontArgument = (font: FontChoice) => `${fontFlag}${font}`;

/** The font named in `argv`; missing or unknown is the default. */
export const fontFromArguments = (argv: ReadonlyArray<string>): FontChoice => {
  const named = argv.find((value) => value.startsWith(fontFlag))?.slice(fontFlag.length);
  return fontChoices.find((font) => font === named) ?? "default";
};
