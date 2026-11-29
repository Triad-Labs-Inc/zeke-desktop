import { Schema } from "effect";

/**
 * How the desktop window is drawn: following the operating system, or
 * always light, or always dark. The choice belongs to the computer, not to
 * an account. The main process applies it (Electron's
 * `nativeTheme.themeSource`), so the window only shows which one is chosen.
 */
export const ThemeChoice = Schema.Literals(["system", "light", "dark"]);

export type ThemeChoice = typeof ThemeChoice.Type;

/** Everything the window needs to show the theme choice. */
export const AppearanceView = Schema.TaggedStruct("AppearanceView", {
  theme: ThemeChoice,
  /** The last problem the person should hear about, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type AppearanceView = typeof AppearanceView.Type;
export type AppearanceViewEncoded = typeof AppearanceView.Encoded;
