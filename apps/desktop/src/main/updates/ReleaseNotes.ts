import {
  decodePublishedReleaseNotes,
  type PublishedRelease,
  type ReleaseNotesLoad,
  type ReleaseNotesView,
  type UpdatesView,
} from "@zeke/shared";
import { compareReleaseVersions } from "@zeke/shared/releaseNotes";
import { Context, Duration, Effect, Layer, Option, Ref, Result } from "effect";
import { PublishedNotesFailed } from "./publishedNotes.ts";
import { UpdatesSettings } from "./updatesFile.ts";

/**
 * The release notes the window may show, and the "Updated to" card.
 *
 * Two sources. The notes **bundled** with this build
 * (`bundledReleaseNotes.ts`) always show, for every version up to the one
 * running, with no network. The notes **published** beside the feed
 * (`publishedNotes.ts`) are fetched only by a copy that updates itself:
 * when the updater finds a version (available, downloading or ready)
 * whose notes the last answer lacks, and whenever the window asks
 * (`refresh`: the notes page opening, or Try again). The last good answer
 * is kept in memory for the run; a failed fetch keeps it. They give the
 * notes of the version announced, and every version's day; for a version
 * bundled, the bundled text wins.
 *
 * What the window sees stops at the newest version the main process knows
 * is real: the one running, or the one the updater announces now
 * (`UpdatesView.newVersion`, which the updater accepted by its rules). A
 * release run that stopped after uploading its notes but before moving
 * the feed leaves notes of a version above that; they are left out. A
 * lower version that never went live cannot be told apart: keeping its
 * notes out of the files is the release process's job
 * (`docs/operations/releases.md`).
 *
 * **"Updated to"**, once per version, per computer: `updates.json`
 * remembers the newest version welcomed (`lastWelcomedVersion`). At
 * start, when the running version is newer than the one remembered, the
 * view says `justUpdated` until the person dismisses it or opens the
 * notes page, which calls `dismissUpdatedNotice` and so remembers the
 * running version. A remembered version above the running one (a
 * downgrade) stays as it is, and nothing shows. A file that is there but
 * could not be read shows nothing and is never written for this
 * (`updatesFile.ts`). With no
 * version remembered (the first install, or an update from a version
 * before this feature, 0.1.2 or earlier, which never wrote one), it is an
 * update only when an earlier run left a file of its own: `updates.json`
 * itself, `accounts.json` (written at the first sign-in),
 * `appearance.json` (the theme) or `mac-options.json` ("keep running");
 * a first install has none of them yet, and someone who never signed in
 * nor changed either setting misses one card. It
 * shows only when this build has notes for the version it runs. Whenever
 * nothing is shown and the running version is newer than the one
 * remembered (or none is), it is remembered at once.
 */

/** Hears about every change, to pass it on to the window. */
export class ReleaseNotesListener extends Context.Service<
  ReleaseNotesListener,
  { changed(view: ReleaseNotesView): Effect.Effect<void> }
>()("@zeke/desktop/ReleaseNotesListener") {}

/** How long a fetch of the published notes may take. */
export const publishedNotesTimeout = Duration.seconds(30);

export interface ReleaseNotesOptions {
  readonly runningVersion: string;
  /** The notes bundled with this build, up to the running version, newest first. */
  readonly bundled: ReadonlyArray<PublishedRelease>;
  /** Whether an earlier run left a file of its own (see the top of this file). */
  readonly earlierRun: boolean;
  /**
   * Fetches the published notes' text, for a copy that updates itself;
   * `undefined` for any other, which never fetches them.
   */
  readonly fetchPublished: Effect.Effect<string, PublishedNotesFailed> | undefined;
}

/** The newest version the window may see notes of: the announced one, if newer than the running one. */
const newestShownVersion = (runningVersion: string, announcedVersion: string | null) =>
  announcedVersion !== null && compareReleaseVersions(announcedVersion, runningVersion) > 0
    ? announcedVersion
    : runningVersion;

/**
 * The releases the window shows, newest first: the published ones up to
 * `newest`, and the bundled ones, whose text wins and which take their day
 * from the published notes.
 */
export const releasesToShow = (
  bundled: ReadonlyArray<PublishedRelease>,
  published: ReadonlyArray<PublishedRelease> | undefined,
  newest: string,
): ReadonlyArray<PublishedRelease> => {
  const byVersion = new Map<string, PublishedRelease>();
  for (const release of published ?? []) {
    if (compareReleaseVersions(release.version, newest) <= 0) {
      byVersion.set(release.version, release);
    }
  }
  for (const release of bundled) {
    if (compareReleaseVersions(release.version, newest) <= 0) {
      byVersion.set(release.version, {
        ...release,
        date: byVersion.get(release.version)?.date ?? release.date,
      });
    }
  }
  return [...byVersion.values()].toSorted((a, b) => compareReleaseVersions(b.version, a.version));
};

/**
 * Whether to show "Updated to" for `runningVersion`: newer than the
 * version remembered, or, with none remembered, after an earlier run; and
 * only with notes for it.
 */
export const isJustUpdated = (
  runningVersion: string,
  lastWelcomedVersion: string | undefined,
  earlierRun: boolean,
  bundled: ReadonlyArray<PublishedRelease>,
) =>
  bundled.some((release) => release.version === runningVersion) &&
  (lastWelcomedVersion === undefined
    ? earlierRun
    : compareReleaseVersions(runningVersion, lastWelcomedVersion) > 0);

/**
 * Whether to remember `runningVersion` as welcomed at start, when no card
 * shows: only when it is newer than the one remembered, or none is, so a
 * downgrade never lowers it.
 */
export const shouldRememberAtStart = (
  runningVersion: string,
  lastWelcomedVersion: string | undefined,
) =>
  lastWelcomedVersion === undefined ||
  compareReleaseVersions(runningVersion, lastWelcomedVersion) > 0;

/** The update statuses in which a version was found, so its notes are worth fetching. */
const foundStatuses: ReadonlyArray<UpdatesView["status"]> = ["available", "downloading", "ready"];

interface ReleaseNotesState {
  /** `UpdatesView.newVersion`. */
  readonly announcedVersion: string | null;
  readonly published: ReleaseNotesLoad;
  /** The last published notes read this run. */
  readonly publishedReleases: ReadonlyArray<PublishedRelease> | undefined;
  /** The version the updater found whose notes were fetched for it, once. */
  readonly fetchedForVersion: string | null;
  readonly fetching: boolean;
  readonly justUpdated: boolean;
}

const makeReleaseNotes = ({
  runningVersion,
  bundled,
  earlierRun,
  fetchPublished,
}: ReleaseNotesOptions) =>
  Effect.gen(function* () {
    const listener = yield* ReleaseNotesListener;
    const settings = yield* UpdatesSettings;
    const scope = yield* Effect.scope;

    const { lastWelcomedVersion, fileExisted, unreadable } = settings.atStart;
    // An unreadable file says nothing about the version welcomed: show nothing.
    const justUpdated =
      !unreadable &&
      isJustUpdated(runningVersion, lastWelcomedVersion, earlierRun || fileExisted, bundled);
    if (!justUpdated && !unreadable && shouldRememberAtStart(runningVersion, lastWelcomedVersion)) {
      yield* settings.setLastWelcomedVersion(runningVersion);
    }

    const state = yield* Ref.make<ReleaseNotesState>({
      announcedVersion: null,
      published: "not-needed",
      publishedReleases: undefined,
      fetchedForVersion: null,
      fetching: false,
      justUpdated,
    });

    const viewOf = (current: ReleaseNotesState): ReleaseNotesView => ({
      _tag: "ReleaseNotesView",
      releases: releasesToShow(
        bundled,
        current.publishedReleases,
        newestShownVersion(runningVersion, current.announcedVersion),
      ),
      runningVersion,
      announcedVersion: current.announcedVersion,
      published: current.published,
      justUpdated: current.justUpdated,
    });

    const view = Ref.get(state).pipe(Effect.map(viewOf));

    /** Tells the listener the current view; a listener that dies changes nothing here. */
    const publish = view.pipe(
      Effect.flatMap((current) => listener.changed(current)),
      Effect.catchDefect(() => Effect.logWarning("Telling the window about release notes failed.")),
    );

    /** Fetches the published notes and reads them, then tells the window how it went. */
    const load = (fetch: Effect.Effect<string, PublishedNotesFailed>) =>
      Effect.gen(function* () {
        const fetched = yield* Effect.result(
          fetch.pipe(
            Effect.timeoutOrElse({
              duration: publishedNotesTimeout,
              orElse: () => Effect.fail(new PublishedNotesFailed()),
            }),
          ),
        );
        const notes = Result.isSuccess(fetched)
          ? decodePublishedReleaseNotes(fetched.success)
          : Option.none();
        if (Result.isFailure(fetched)) {
          yield* Effect.logWarning("Fetching the published release notes failed.");
        } else if (Option.isNone(notes)) {
          yield* Effect.logWarning("The published release notes were not readable.");
        }
        yield* Ref.update(state, (current): ReleaseNotesState => ({
          ...current,
          fetching: false,
          published: Option.isSome(notes) ? "loaded" : "failed",
          publishedReleases: Option.isSome(notes)
            ? notes.value.releases
            : current.publishedReleases,
        }));
        yield* publish;
      });

    /** Starts a fetch in the background, unless one is under way or this copy never fetches. */
    const startFetch = Effect.gen(function* () {
      if (fetchPublished === undefined) {
        return;
      }
      const starts = yield* Ref.modify(state, (current): readonly [boolean, ReleaseNotesState] =>
        current.fetching
          ? [false, current]
          : [true, { ...current, fetching: true, published: "loading" }],
      );
      if (starts) {
        yield* publish;
        yield* Effect.forkIn(load(fetchPublished), scope);
      }
    });

    /**
     * Follows the updater: the version it announces, and fetches the published notes once for a version it found whose
     * notes the last answer lacks.
     */
    const followUpdates = (updates: UpdatesView) =>
      Effect.gen(function* () {
        const announced = updates.newVersion;
        const outcome = yield* Ref.modify(
          state,
          (current): readonly [{ changed: boolean; fetch: boolean }, ReleaseNotesState] => {
            const fetchNow =
              announced !== null &&
              foundStatuses.includes(updates.status) &&
              current.fetchedForVersion !== announced &&
              current.publishedReleases?.some((release) => release.version === announced) !== true;
            const next = {
              ...current,
              announcedVersion: announced,
              fetchedForVersion: fetchNow ? announced : current.fetchedForVersion,
            };
            return [{ changed: current.announcedVersion !== announced, fetch: fetchNow }, next];
          },
        );
        if (outcome.changed) {
          yield* publish;
        }
        if (outcome.fetch) {
          yield* startFetch;
        }
      });

    /** Hides "Updated to" for good: remembers the running version as welcomed. */
    const dismissUpdatedNotice = Effect.gen(function* () {
      const wasShown = yield* Ref.modify(
        state,
        (current): readonly [boolean, ReleaseNotesState] => [
          current.justUpdated,
          { ...current, justUpdated: false },
        ],
      );
      if (wasShown) {
        yield* settings.setLastWelcomedVersion(runningVersion);
        yield* publish;
      }
    });

    return ReleaseNotes.of({ view, refresh: startFetch, dismissUpdatedNotice, followUpdates });
  });

export class ReleaseNotes extends Context.Service<
  ReleaseNotes,
  {
    readonly view: Effect.Effect<ReleaseNotesView>;
    /** Fetches the published notes again, for a copy that updates itself; it returns once started. */
    readonly refresh: Effect.Effect<void>;
    /** Hides "Updated to" for good. */
    readonly dismissUpdatedNotice: Effect.Effect<void>;
    /** Hears every updates view, to know the version announced. */
    followUpdates(updates: UpdatesView): Effect.Effect<void>;
  }
>()("@zeke/desktop/ReleaseNotes") {
  static readonly layer = (options: ReleaseNotesOptions) =>
    Layer.effect(ReleaseNotes, makeReleaseNotes(options));
}
