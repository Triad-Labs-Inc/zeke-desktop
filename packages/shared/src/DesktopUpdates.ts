import { Schema } from "effect";

/**
 * What the desktop window may know about updating the app. The main
 * process finds, downloads and checks updates by itself; the window only
 * shows that one is ready and asks to restart. No address, path or file
 * crosses IPC.
 *
 * - `unavailable`: this copy never updates itself (a development run, or
 *   not macOS).
 * - `idle`: nothing to do until the next check.
 * - `checking`: asking whether there is a newer version, or, from the
 *   menu, whether the one downloaded (`newVersion`) is still the newest.
 * - `downloading`: a newer version is being downloaded and checked.
 * - `ready`: a newer version is downloaded and checked. Nothing happens
 *   until the person restarts to update.
 * - `restarting`: the person asked; Zeke is confirming the update with the
 *   feed, then handing it to macOS, and will quit.
 * - `stopped`: installing failed; nothing more is checked or installed until
 *   Zeke is quit and opened again.
 */
export const UpdateStatus = Schema.Literals([
  "unavailable",
  "idle",
  "checking",
  "downloading",
  "ready",
  "restarting",
  "stopped",
]);

export type UpdateStatus = typeof UpdateStatus.Type;

/** Everything the window needs to show an update. */
export const UpdatesView = Schema.TaggedStruct("UpdatesView", {
  status: UpdateStatus,
  /** The version running now. */
  runningVersion: Schema.String,
  /**
   * The newer version while `downloading`, `ready` or `restarting`, and
   * while `checking` that it is still the newest; `null` otherwise.
   */
  newVersion: Schema.NullOr(Schema.String),
  /** The last problem the person should hear about, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type UpdatesView = typeof UpdatesView.Type;
export type UpdatesViewEncoded = typeof UpdatesView.Encoded;
