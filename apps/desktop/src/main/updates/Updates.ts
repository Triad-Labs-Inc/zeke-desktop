import type { UpdatesView } from "@zeke/shared";
import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { Context, Deferred, Duration, Effect, Layer, Ref, Result, Schema } from "effect";
import { appId, installedAppName } from "../appIdentity.ts";
import { type Announcement, holdsOnlyTheApp, isAcceptable, isAnnouncedApp } from "./updateRules.ts";

/**
 * Updating the installed app on macOS. Only an installed release on macOS
 * has this service's working layer; every other run has `Updates.inert`,
 * which asks nothing of anyone (`electronServices.ts` chooses).
 *
 * About ten seconds after start, then every four hours, it asks the feed
 * whether there is a newer version. It accepts one only by the rules of
 * `updateRules.ts`, downloads it in the background, checks the archive,
 * and then says it is ready. Nothing restarts by itself: only
 * `installUpdate`, which the person starts from the window or the menu,
 * asks the feed once more and, if it still announces that version, hands
 * the update to Squirrel.Mac (which checks it again) and quits.
 *
 * A periodic check starts only from `idle`. Check for Updates… also starts
 * from `ready`, and then asks the feed whether the update in hand is still
 * the one it announces. A failed check or download is quiet: it goes back
 * to where it started, logs a fixed sentence and waits for the next one.
 * What the person asked for (an install, or a check from the menu) always
 * tells them how it ended.
 *
 * A check or download that takes too long is interrupted, and the
 * `Updater` stops electron-updater's work with it, so nothing keeps
 * running behind the state. Handing over to Squirrel.Mac has no time
 * limit: once handed over, the update installs or fails whenever
 * Squirrel.Mac says, and until then the app shows it restarting.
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
    /**
     * Asks the feed for the newest version: `undefined` when electron-updater
     * found none newer. Interrupting it stops the request.
     */
    readonly check: Effect.Effect<Announcement | undefined, UpdaterFailed>;
    /**
     * Downloads the version `check` just found, and answers the archive's
     * path: the very file Squirrel.Mac is handed at `install`. Interrupting
     * it cancels the download.
     */
    readonly download: Effect.Effect<string, UpdaterFailed>;
    /** Lists a downloaded archive and reads its app's `Info.plist`. */
    readArchive(file: string): Effect.Effect<ArchiveContents, UpdaterFailed>;
    /** Deletes a downloaded archive that was refused. */
    discard(file: string): Effect.Effect<void>;
    /**
     * Hands the archive downloaded last to Squirrel.Mac and quits to install
     * it. It never succeeds: on success the app quits; it fails when
     * Squirrel.Mac refuses the update or cannot install it, however late.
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
  notConfirmed: "Zeke could not confirm the update. Check your connection and try again.",
  withdrawn: "That update is no longer available. Zeke will look for a newer one.",
} as const;

/** How long after start the first check waits, so it never competes with opening the window. */
export const firstCheckDelay = Duration.seconds(10);

/** How long after one check the next starts. */
export const checkInterval = Duration.hours(4);

/**
 * How long a step may take before it is interrupted and counts as failed.
 * electron-updater's requests have no timeout under Electron (its socket
 * timeout waits for a `socket` event Electron's requests never send), and a
 * step that never ended would stop every later check.
 */
export const stepTimeouts = {
  check: Duration.minutes(2),
  // An archive is over 100 MB, and a connection can be slow.
  download: Duration.hours(1),
};

/** Interrupts a step and fails it with `UpdaterFailed` once `duration` has passed. */
const failAfter = (duration: Duration.Duration) =>
  Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(new UpdaterFailed()) });

/** A downloaded and checked update, waiting for the person. */
interface InHand {
  readonly version: string;
  /** The archive, which electron-updater hands Squirrel.Mac at `install`. */
  readonly file: string;
}

/** Where updating is. The answer of a running check waits in `answer`. */
type Progress =
  | { readonly status: "idle" }
  | { readonly status: "checking"; readonly answer: Deferred.Deferred<CheckAnswer> }
  | { readonly status: "downloading"; readonly version: string }
  | ({ readonly status: "ready" | "restarting" } & InHand);

interface UpdatesState {
  readonly progress: Progress;
  readonly notice: string | null;
}

/** What the feed says now: a version to get, nothing newer, or no answer. */
type FeedAnswer =
  | { readonly kind: "version"; readonly version: string }
  | { readonly kind: "none" }
  | { readonly kind: "failed" };

/** The view of `progress`, for the working service and the inert one alike. */
const viewOf = (
  runningVersion: string,
  progress: Progress | { readonly status: "unavailable" },
  notice: string | null,
): UpdatesView => ({
  _tag: "UpdatesView",
  status: progress.status,
  runningVersion,
  newVersion: "version" in progress ? progress.version : null,
  notice,
});

const makeUpdates = Effect.gen(function* () {
  const updater = yield* Updater;
  const listener = yield* UpdatesListener;
  const prompt = yield* UpdatePrompt;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<UpdatesState>({ progress: { status: "idle" }, notice: null });

  const view: Effect.Effect<UpdatesView> = Ref.get(state).pipe(
    Effect.map(({ progress, notice }) => viewOf(updater.runningVersion, progress, notice)),
  );

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  const setProgress = (progress: Progress, notice: string | null = null) =>
    Ref.set(state, { progress, notice }).pipe(Effect.andThen(publish));

  /** Asks the feed, and judges its answer by `updateRules.ts`. */
  const askFeed: Effect.Effect<FeedAnswer> = Effect.gen(function* () {
    const checked = yield* Effect.result(updater.check.pipe(failAfter(stepTimeouts.check)));
    if (Result.isFailure(checked)) {
      yield* Effect.logWarning("Checking for an update failed.");
      return { kind: "failed" } as const;
    }
    const announcement = checked.success;
    if (announcement === undefined) {
      return { kind: "none" } as const;
    }
    if (!isAcceptable(announcement, updater.runningVersion, macUpdateFeedUrl)) {
      yield* Effect.logWarning("The update feed announced a version or a file Zeke refuses.");
      return { kind: "none" } as const;
    }
    return { kind: "version", version: announcement.version } as const;
  });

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
   * Downloads `version`, checks the archive, and ends `ready`, or `idle`
   * when either fails. `notice` shows until then.
   */
  const getVersion = (version: string, notice: string | null) =>
    Effect.gen(function* () {
      yield* setProgress({ status: "downloading", version }, notice);
      const downloaded = yield* Effect.result(
        updater.download.pipe(failAfter(stepTimeouts.download)),
      );
      if (Result.isFailure(downloaded)) {
        yield* Effect.logWarning("Downloading an update failed.");
        return yield* setProgress({ status: "idle" });
      }
      const file = downloaded.success;
      if (!(yield* isArchiveOf(file, version))) {
        yield* updater.discard(file);
        yield* Effect.logWarning("A downloaded update was not the app it announced.");
        return yield* setProgress({ status: "idle" });
      }
      return yield* setProgress({ status: "ready", version, file });
    });

  /** Follows what the feed says: nothing to do, or a version to download. */
  const followFeed = (found: FeedAnswer, notice: string | null) =>
    found.kind === "version"
      ? getVersion(found.version, notice)
      : setProgress({ status: "idle" }, notice);

  /** Drops the update in hand, which the feed no longer announces, and follows the feed. */
  const replaceInHand = (inHand: InHand, found: FeedAnswer, notice: string | null) =>
    updater
      .discard(inHand.file)
      .pipe(
        Effect.andThen(
          Effect.logWarning("The update in hand is no longer the one the feed announces."),
        ),
        Effect.andThen(followFeed(found, notice)),
      );

  /** Whether the feed still announces exactly the update in hand. */
  const confirms = (found: FeedAnswer, inHand: InHand) =>
    found.kind === "version" && found.version === inHand.version;

  /**
   * One check, from `checking` to where it ends, started from `idle` or,
   * when the person asked, from the update in hand. `answer` is settled as
   * soon as the check knows what to tell the person, before any download.
   */
  const runCheck = (answer: Deferred.Deferred<CheckAnswer>, inHand: InHand | undefined) =>
    Effect.gen(function* () {
      const found = yield* askFeed;
      if (found.kind === "failed") {
        yield* setProgress(
          inHand === undefined ? { status: "idle" } : { status: "ready", ...inHand },
        );
        return yield* Deferred.succeed(answer, { kind: "failed" });
      }
      if (inHand !== undefined && confirms(found, inHand)) {
        yield* setProgress({ status: "ready", ...inHand });
        return yield* Deferred.succeed(answer, { kind: "ready", version: inHand.version });
      }
      yield* Deferred.succeed(
        answer,
        found.kind === "version"
          ? { kind: "downloading", version: found.version }
          : { kind: "up-to-date", runningVersion: updater.runningVersion },
      );
      return yield* inHand === undefined
        ? followFeed(found, null)
        : replaceInHand(inHand, found, null);
    }).pipe(
      // Never leave a check running forever: the next one would never start.
      Effect.catchCause(() =>
        Effect.logWarning("Checking for an update stopped unexpectedly.").pipe(
          Effect.andThen(setProgress({ status: "idle" })),
          Effect.andThen(Deferred.succeed(answer, { kind: "failed" })),
        ),
      ),
    );

  /**
   * Starts a check from `idle`, or, when `confirmReady`, from `ready`, and
   * returns where its answer arrives: the new check's, the running check's,
   * or what the update in hand already says.
   */
  const beginCheck = (confirmReady: boolean) =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<CheckAnswer>();
      const [found, starts] = yield* Ref.modify(
        state,
        (current): readonly [readonly [Progress, boolean], UpdatesState] => {
          const { progress } = current;
          const startsHere =
            progress.status === "idle" || (confirmReady && progress.status === "ready");
          return [
            [progress, startsHere],
            startsHere ? { progress: { status: "checking", answer }, notice: null } : current,
          ];
        },
      );
      if (starts) {
        yield* publish;
        const inHand = found.status === "ready" ? found : undefined;
        yield* Effect.forkIn(runCheck(answer, inHand), scope);
        return answer;
      }
      if (found.status === "checking") {
        return found.answer;
      }
      // `idle` always starts, so an update is under way, and answers at once;
      // one restarting was ready, and asked for already.
      if ("version" in found) {
        const kind = found.status === "downloading" ? "downloading" : "ready";
        yield* Deferred.succeed(answer, { kind, version: found.version });
      }
      return answer;
    });

  /**
   * Hands the update to Squirrel.Mac. On success the app quits during it;
   * a failure, however late, returns, and the person hears about it.
   */
  const handOver = updater.install.pipe(
    Effect.exit,
    Effect.andThen(Effect.logWarning("Installing an update failed.")),
    Effect.andThen(setProgress({ status: "idle" }, notices.installFailed)),
  );

  /**
   * Asks the feed whether it still announces the update in hand, and hands
   * it over only if so. A feed that cannot be reached keeps it ready; one
   * that announces anything else drops it and follows the feed.
   */
  const confirmAndHandOver = (inHand: InHand) =>
    Effect.gen(function* () {
      const found = yield* askFeed;
      if (found.kind === "failed") {
        return yield* setProgress({ status: "ready", ...inHand }, notices.notConfirmed);
      }
      if (confirms(found, inHand)) {
        return yield* handOver;
      }
      return yield* replaceInHand(inHand, found, notices.withdrawn);
    });

  /** Moves a ready update to `restarting` at once, and confirms and hands it over in the background. */
  const installUpdate = Effect.gen(function* () {
    const ready = yield* Ref.modify(
      state,
      (current): readonly [InHand | undefined, UpdatesState] =>
        current.progress.status === "ready"
          ? [
              current.progress,
              { progress: { ...current.progress, status: "restarting" }, notice: null },
            ]
          : [undefined, current],
    );
    if (ready !== undefined) {
      yield* publish;
      yield* Effect.forkIn(confirmAndHandOver(ready), scope);
    }
  });

  const checkFromMenu = Effect.gen(function* () {
    const answer = yield* Deferred.await(yield* beginCheck(true));
    if (yield* prompt.answerCheck(answer)) {
      yield* installUpdate;
    }
  });

  yield* Effect.forkIn(
    Effect.sleep(firstCheckDelay).pipe(
      Effect.andThen(
        Effect.forever(beginCheck(false).pipe(Effect.andThen(Effect.sleep(checkInterval)))),
      ),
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
        view: Effect.succeed(viewOf(runningVersion, { status: "unavailable" }, null)),
        installUpdate: Effect.void,
        checkFromMenu: Effect.void,
      }),
    );
}
