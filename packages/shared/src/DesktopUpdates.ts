import { Schema } from "effect";
import { PublishedRelease } from "./PublishedReleaseNotes.ts";

/**
 * What the desktop window may know about updating the app. The main
 * process finds, downloads and checks updates; the window shows where that
 * is and asks for four things, none with more than one boolean: check now,
 * download the version available, download automatically or not, and
 * restart into the update that is ready. Only numbers, booleans, version
 * strings, the literals below and the fixed sentences of `notice` cross
 * IPC: no address, path, file name or key of an update ever does. The
 * window owns the words for everything else.
 *
 * - `unavailable`: this copy never updates itself (a development run, not
 *   macOS, or a build that is not a signed release).
 * - `idle`: nothing to do until the next check.
 * - `checking`: asking whether there is a newer version, or whether the one
 *   downloaded or available (`newVersion`) is still the newest.
 * - `available`: a newer version was found and nothing is downloaded,
 *   because automatic downloads are off; it waits for the person.
 * - `downloading`: a newer version is being downloaded and checked.
 * - `ready`: a newer version is downloaded and checked. Nothing happens
 *   until the person restarts to update.
 * - `restarting`: the person asked; Zeke is confirming the update with the
 *   feed, then handing it to macOS, and will quit.
 * - `stopped`: installing failed, or a downloaded update that changed
 *   after its check could not be deleted; nothing more is checked,
 *   downloaded or installed until Zeke is quit and opened again.
 */
export const UpdateStatus = Schema.Literals([
  "unavailable",
  "idle",
  "checking",
  "available",
  "downloading",
  "ready",
  "restarting",
  "stopped",
]);

export type UpdateStatus = typeof UpdateStatus.Type;

/** The operating system this build runs on, for "Zeke 0.1.2 for Mac". */
export const UpdatePlatform = Schema.Literals(["mac", "windows", "linux", "other"]);

export type UpdatePlatform = typeof UpdatePlatform.Type;

/** The chip this build is made for, from `process.arch`; `null` for any other. */
export const UpdateChip = Schema.NullOr(Schema.Literals(["arm64", "x64"]));

export type UpdateChip = typeof UpdateChip.Type;

/** Which step of the latest check or download failed; the window says it in its own words. */
export const UpdateProblem = Schema.Literals(["check", "download"]);

export type UpdateProblem = typeof UpdateProblem.Type;

/** Everything the window needs to show an update. */
export const UpdatesView = Schema.TaggedStruct("UpdatesView", {
  status: UpdateStatus,
  /** The version running now. */
  runningVersion: Schema.String,
  platform: UpdatePlatform,
  chip: UpdateChip,
  /**
   * The newer version while `available`, `downloading`, `ready` or
   * `restarting`, and while `checking` that it is still the newest; `null`
   * otherwise.
   */
  newVersion: Schema.NullOr(Schema.String),
  /** Why a restart to update did not happen, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
  /** The latest check or download failed; `null` once a later check is answered. */
  problem: Schema.NullOr(UpdateProblem),
  /** When the feed last answered a check, in epoch milliseconds; `null` before any answer this run. */
  lastCheckedAt: Schema.NullOr(Schema.Finite),
  /**
   * How far the download has come, while `downloading`; `null` otherwise.
   * Until electron-updater first reports (it reports only once the
   * download's size is known), `receivedBytes` is 0 and `totalBytes` null.
   */
  download: Schema.NullOr(
    Schema.Struct({
      receivedBytes: Schema.Finite,
      totalBytes: Schema.NullOr(Schema.Finite),
    }),
  ),
  /** Whether a version found is downloaded at once, without asking. */
  automaticDownloads: Schema.Boolean,
});

export type UpdatesView = typeof UpdatesView.Type;
export type UpdatesViewEncoded = typeof UpdatesView.Encoded;

/**
 * Where the published release notes are (`release-notes.json` beside the
 * feed), which only a copy that updates itself fetches:
 *
 * - `not-needed`: not asked for (this copy does not update itself, or
 *   nothing called for them yet); the notes bundled with this build show.
 * - `loading`: being fetched.
 * - `loaded`: the latest fetch was read.
 * - `failed`: the latest fetch failed; the last notes read, if any, still
 *   show.
 */
export const ReleaseNotesLoad = Schema.Literals(["not-needed", "loading", "loaded", "failed"]);

export type ReleaseNotesLoad = typeof ReleaseNotesLoad.Type;

/**
 * The release notes the window may show, apart from `UpdatesView`, which
 * the main process sends every half second while a download runs. Only
 * versions, days, the notes' text and literals cross IPC: never the
 * address they came from. The text is untrusted (the published notes come
 * from the bucket) and the window shows it only as text.
 */
export const ReleaseNotesView = Schema.TaggedStruct("ReleaseNotesView", {
  /**
   * Every release up to the newest version the main process knows is
   * real (the running one, or the one the updater announces), newest
   * first: the notes bundled with this build, with the published notes for
   * the rest and for the days.
   */
  releases: Schema.Array(PublishedRelease),
  /** The version running now. */
  runningVersion: Schema.String,
  /** The newer version the updater announces or holds, as `UpdatesView.newVersion`; `null` for none. */
  announcedVersion: Schema.NullOr(Schema.String),
  /** The version downloaded and ready to install; `null` for none. */
  readyVersion: Schema.NullOr(Schema.String),
  /** Where the published notes are. */
  published: ReleaseNotesLoad,
  /**
   * Whether Zeke was updated to the running version since the person last
   * saw it announced: the window shows "Updated to Zeke …" once, until
   * the person dismisses it or opens the notes.
   */
  justUpdated: Schema.Boolean,
});

export type ReleaseNotesView = typeof ReleaseNotesView.Type;
export type ReleaseNotesViewEncoded = typeof ReleaseNotesView.Encoded;
