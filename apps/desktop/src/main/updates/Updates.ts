import type { UpdatesView } from "@zeke/shared";
import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { Context, Deferred, Duration, Effect, Layer, Ref, Result, Schema } from "effect";
import { appId, installedAppName } from "../appIdentity.ts";
import { type Announcement, holdsOnlyTheApp, isAcceptable, isAnnouncedApp } from "./updateRules.ts";

/**
 * Updating the installed app on macOS. Only an installed build on macOS
 * has this service's working layer; every other run has `Updates.inert`,
 * which asks nothing of anyone (`electronServices.ts` chooses).
 *
 * About ten seconds after start, then every four hours, it asks the feed
 * whether there is a newer version. It accepts one only by the rules of
 * `updateRules.ts`, downloads it in the background, checks the archive,
 * and then says it is ready. Nothing restarts by itself: only
 * `installUpdate`, which the person starts from the window or the menu,
 * hands the update to Squirrel.Mac (which checks its signature) and quits.
 *
 * A check starts only from `idle`: one that is running, downloading or
 * ready makes the next one do nothing. A failed check or download is
 * quiet: it goes back to `idle`, logs a fixed sentence and waits for the
 * next one. Only a failed install, which the person asked for, shows a
 * notice, until the next check starts.
 */

/** A step of updating failed. Nothing about why is kept: it is logged as a fixed sentence. */
export class UpdaterFailed extends Schema.TaggedError<
  UpdaterFailed,
  { readonly brand: unique symbol }
>()("UpdaterFailed", {}) {}

/** What a downloaded archive holds, as `unzip` reads it. */
export interface ArchiveContents {
  /** Every entry's name, folders ending with `/`. */
  readonly entries: ReadonlyArray<string>;
  /** The text of the app's `Info.plist` (`infoPlistEntry`). */
  readonly infoPlist: string;
}

/** electron-updater and the archive tools, behind the calls this service makes. */
export class Updater extends Context.Service<
  Updater,
  {
    /** The version running now. */
    readonly runningVersion: string;
    /** Asks the feed for the newest version: `undefined` when electron-updater found none newer. */
    readonly check: Effect.Effect<Announcement | undefined, UpdaterFailed>;
    /**
     * Downloads the version `check` just found, and answers the archive's
     * path: the very file Squirrel.Mac is handed at `install`.
     */
    readonly download: Effect.Effect<string, UpdaterFailed>;
    /** Lists a downloaded archive and reads its app's `Info.plist`. */
    readArchive(file: string): Effect.Effect<ArchiveContents, UpdaterFailed>;
    /** Deletes a downloaded archive that was refused. */
    discard(file: string): Effect.Effect<void>;
    /**
     * Hands the downloaded archive to Squirrel.Mac and quits to install it.
     * It never succeeds: on success the app quits; it fails when
     * Squirrel.Mac refuses the update or cannot install it.
     */
    readonly install: Effect.Effect<never, UpdaterFailed>;
  }
>()("@zeke/desktop/Updater") {}

/** Hears about every change, to pass it on to the window. */
export class UpdatesListener extends Context.Service<
  UpdatesListener,
  { changed(view: UpdatesView): Effect.Effect<void> }
>()("@zeke/desktop/UpdatesListener") {}

/** What a check the person asked for found. */
export type CheckAnswer =
  | { readonly kind: "up-to-date"; readonly runningVersion: string }
  | { readonly kind: "downloading"; readonly version: string }
  | { readonly kind: "ready"; readonly version: string }
  | { readonly kind: "failed" };

/** Tells the person what a check from the menu found. */
export class UpdatePrompt extends Context.Service<
  UpdatePrompt,
  {
    /** Shows `answer`; resolves to whether the person chose to restart to update now. */
    answerCheck(answer: CheckAnswer): Effect.Effect<boolean>;
  }
>()("@zeke/desktop/UpdatePrompt") {}

/** What people read when updating goes wrong. */
export const notices = {
  installFailed: "Zeke could not install the update. It will try again later.",
} as const;

/** How long after start the first check waits, so it never competes with opening the window. */
export const firstCheckDelay = Duration.seconds(10);

/** How long after one check the next starts. */
export const checkInterval = Duration.hours(4);

/**
 * How long each step may take before it counts as failed. electron-updater
 * sets no timeout of its own under Electron, and a step that never ended
 * would stop every later check.
 */
export const stepTimeouts = {
  check: Duration.minutes(2),
  // An archive is over 100 MB, and a connection can be slow.
  download: Duration.hours(1),
  // Squirrel.Mac taking the update from the downloaded file.
  install: Duration.minutes(5),
};

/** Fails a step with `UpdaterFailed` once `duration` has passed. */
const failAfter = (duration: Duration.Duration) =>
  Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(new UpdaterFailed()) });

/** Where updating is. The answer of a running check waits in `answer`. */
type Progress =
  | { readonly status: "idle" }
  | { readonly status: "checking"; readonly answer: Deferred.Deferred<CheckAnswer> }
  | { readonly status: "downloading" | "ready" | "restarting"; readonly version: string };

interface UpdatesState {
  readonly progress: Progress;
  readonly notice: string | null;
}

const makeUpdates = Effect.gen(function* () {
  const updater = yield* Updater;
  const listener = yield* UpdatesListener;
  const prompt = yield* UpdatePrompt;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<UpdatesState>({ progress: { status: "idle" }, notice: null });

  const view: Effect.Effect<UpdatesView> = Ref.get(state).pipe(
    Effect.map(({ progress, notice }) => ({
      _tag: "UpdatesView",
      status: progress.status,
      runningVersion: updater.runningVersion,
      newVersion: "version" in progress ? progress.version : null,
      notice,
    })),
  );

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  const setProgress = (progress: Progress, notice: string | null = null) =>
    Ref.set(state, { progress, notice }).pipe(Effect.andThen(publish));

  /** Whether `file` is the app at `version`; see `updateRules.ts`. */
  const isArchiveOf = (file: string, version: string) =>
    updater.readArchive(file).pipe(
      Effect.map(
        ({ entries, infoPlist }) =>
          holdsOnlyTheApp(entries, installedAppName) && isAnnouncedApp(infoPlist, version, appId),
      ),
      Effect.orElseSucceed(() => false),
    );

  /**
   * One check, from `checking` to where it ends. `answer` is settled as
   * soon as the check knows what to tell the person, before the download;
   * settling it again later changes nothing.
   */
  const runCheck = (answer: Deferred.Deferred<CheckAnswer>) => {
    const settle = (progress: Progress, settled: CheckAnswer) =>
      setProgress(progress).pipe(Effect.andThen(Deferred.succeed(answer, settled)), Effect.asVoid);
    const failed = (sentence: string) =>
      Effect.logWarning(sentence).pipe(
        Effect.andThen(settle({ status: "idle" }, { kind: "failed" })),
      );
    const upToDate = settle(
      { status: "idle" },
      { kind: "up-to-date", runningVersion: updater.runningVersion },
    );

    return Effect.gen(function* () {
      const checked = yield* Effect.result(updater.check.pipe(failAfter(stepTimeouts.check)));
      if (Result.isFailure(checked)) {
        return yield* failed("Checking for an update failed.");
      }
      const announcement = checked.success;
      if (announcement === undefined) {
        return yield* upToDate;
      }
      if (!isAcceptable(announcement, updater.runningVersion, macUpdateFeedUrl)) {
        yield* Effect.logWarning("The update feed announced a version or a file Zeke refuses.");
        return yield* upToDate;
      }

      const { version } = announcement;
      yield* settle({ status: "downloading", version }, { kind: "downloading", version });
      const downloaded = yield* Effect.result(
        updater.download.pipe(failAfter(stepTimeouts.download)),
      );
      if (Result.isFailure(downloaded)) {
        return yield* failed("Downloading an update failed.");
      }
      const file = downloaded.success;
      if (!(yield* isArchiveOf(file, version))) {
        yield* updater.discard(file);
        return yield* failed("A downloaded update was not the app it announced.");
      }
      return yield* setProgress({ status: "ready", version });
    }).pipe(
      // Never leave a check running forever: the next one would never start.
      Effect.catchCause(() => failed("Checking for an update stopped unexpectedly.")),
    );
  };

  /**
   * Starts a check if none is under way, and returns where its answer
   * arrives: the new check's, the running check's, or what the update in
   * hand already says.
   */
  const beginCheck = Effect.gen(function* () {
    const answer = yield* Deferred.make<CheckAnswer>();
    const found = yield* Ref.modify(state, (current): readonly [Progress, UpdatesState] =>
      current.progress.status === "idle"
        ? [current.progress, { progress: { status: "checking", answer }, notice: null }]
        : [current.progress, current],
    );
    if (found.status === "idle") {
      yield* publish;
      yield* Effect.forkIn(runCheck(answer), scope);
      return answer;
    }
    if (found.status === "checking") {
      return found.answer;
    }
    // The update in hand answers at once; one restarting is ready, and asked for already.
    const kind = found.status === "downloading" ? "downloading" : "ready";
    yield* Deferred.succeed(answer, { kind, version: found.version });
    return answer;
  });

  /**
   * Hands the update to Squirrel.Mac. On success the app quits during it;
   * anything that returns is a failure, which the person hears about.
   */
  const handOver = updater.install.pipe(
    failAfter(stepTimeouts.install),
    Effect.exit,
    Effect.andThen(Effect.logWarning("Installing an update failed.")),
    Effect.andThen(setProgress({ status: "idle" }, notices.installFailed)),
  );

  /** Moves a ready update to `restarting` at once, and hands it over in the background. */
  const installUpdate = Effect.gen(function* () {
    const restarting = yield* Ref.modify(state, (current): readonly [boolean, UpdatesState] =>
      current.progress.status === "ready"
        ? [true, { progress: { ...current.progress, status: "restarting" }, notice: null }]
        : [false, current],
    );
    if (restarting) {
      yield* publish;
      yield* Effect.forkIn(handOver, scope);
    }
  });

  const checkFromMenu = Effect.gen(function* () {
    const answer = yield* Deferred.await(yield* beginCheck);
    if (yield* prompt.answerCheck(answer)) {
      yield* installUpdate;
    }
  });

  yield* Effect.forkIn(
    Effect.sleep(firstCheckDelay).pipe(
      Effect.andThen(Effect.forever(beginCheck.pipe(Effect.andThen(Effect.sleep(checkInterval))))),
    ),
    scope,
  );

  return Updates.of({ view, installUpdate, checkFromMenu });
});

export class Updates extends Context.Service<
  Updates,
  {
    readonly view: Effect.Effect<UpdatesView>;
    /** Restarts to install the update that is ready; does nothing when none is. */
    readonly installUpdate: Effect.Effect<void>;
    /** A check the person asked for from the menu: it always tells them what it found. */
    readonly checkFromMenu: Effect.Effect<void>;
  }
>()("@zeke/desktop/Updates") {
  static readonly layer = Layer.effect(Updates, makeUpdates);

  /** For a run that never updates itself: it checks nothing and says so. */
  static readonly inert = (runningVersion: string) =>
    Layer.succeed(
      Updates,
      Updates.of({
        view: Effect.succeed({
          _tag: "UpdatesView",
          status: "unavailable",
          runningVersion,
          newVersion: null,
          notice: null,
        }),
        installUpdate: Effect.void,
        checkFromMenu: Effect.void,
      }),
    );
}
