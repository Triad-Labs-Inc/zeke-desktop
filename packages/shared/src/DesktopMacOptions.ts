import { Schema } from "effect";

/**
 * What the window needs to show Settings' "On this Mac" group. Both
 * options belong to the computer, not to an account. The main process
 * keeps them: macOS itself remembers the login item, and
 * `mac-options.json` remembers whether Zeke keeps running with its window
 * closed.
 */
export const MacOptionsView = Schema.TaggedStruct("MacOptionsView", {
  /** Whether the group applies at all: only on macOS. */
  applies: Schema.Boolean,
  /** Whether macOS opens Zeke when the person logs in, as macOS reports it. */
  openAtLogin: Schema.Boolean,
  /** Whether `openAtLogin` can be changed here: only in the installed app. */
  canChangeOpenAtLogin: Schema.Boolean,
  /** Whether closing the window hides it and keeps Zeke running. */
  keepRunning: Schema.Boolean,
  /** Whether a scene covers the window while Mission Control is open. */
  missionControlScene: Schema.Boolean,
  /** The last problem the person should hear about, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type MacOptionsView = typeof MacOptionsView.Type;
export type MacOptionsViewEncoded = typeof MacOptionsView.Encoded;
