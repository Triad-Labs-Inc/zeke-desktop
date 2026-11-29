import type {
  UpdateChip,
  UpdatePlatform,
  UpdateProblem,
  UpdatesView,
  UpdateStatus,
} from "@zeke/shared";
import { Clock, Context, Duration, Effect, Layer, Ref, Result, Semaphore } from "effect";
import path from "node:path";
import { appId, installedAppName } from "../appIdentity.ts";
import { type DownloadProgress, Updater, UpdaterFailed } from "./updater.ts";
import {
  type Announcement,
  type ArchiveFacts,
  isAcceptable,
  isAnnouncedArchive,
  isArchiveToHandOver,
  isNewerVersion,
  isSameArchive,
  type ThisApp,
} from "./updateRules.ts";
import { readAutomaticDownloads, UpdatesFile, writeAutomaticDownloads } from "./updatesFile.ts";

/**
 * Updating the installed app on macOS. Only an installed release on macOS
 * has this service's working layer; every other run has `Updates.inert`,
 * which asks nothing of anyone (`electronServices.ts` chooses).
 *
 * About ten seconds after start, then every hour, it asks the feed
 * whether there is a newer version. It accepts one only by the rules of
 * `updateRules.ts`. With automatic downloads on (the default, remembered
 * in `updates.json`, see `updatesFile.ts`) it downloads it in the
 * background, checks the archive, and then says it is ready. With them
 * off it stops at `available`, downloading nothing, until the person asks
 * (`downloadAvailable`, or turning automatic downloads on), which runs a
 * whole check again, with the download forced for that one flow, so every
 * rule is asked afresh. Nothing restarts by itself: only an install, which
 * the person starts from the window, reads the file through again
 * (`isUnchanged`), then asks the feed once more (`reconfirm`) and, if it
 * still announces that archive, hands the update to Squirrel.Mac (which
 * checks it again) and quits.
 *
 * A periodic check starts only from `idle` or `available`. A check the
 * person asks for (`checkNow`, from Settings › Updates, the account menu
 * or the Mac menu) starts from those too, and from `ready`: the update in
 * hand stays held, `confirming`, while the feed is asked whether it still
 * announces it. From any other state it starts nothing: only one flow runs
 * at a time. A check from `available` that finds no answer stays
 * `available`; one that finds nothing newer (or the version withdrawn)
 * goes back to `idle`; one that finds a version follows the setting again.
 *
 * A failed check or download goes back to where it started, logs a fixed
 * sentence and waits for the next one. The view says so (`problem`) after
 * a failed download, and after a failed check only when the person asked
 * for it, so a laptop offline for a minute shows nothing red; the next
 * answer from the feed clears it. Every path that lets go of an update in
 * hand deletes its archive, and a flow that dies deletes whatever archive
 * the state holds (`forkGuarded`). Why a restart did not happen is the
 * view's `notice`.
 *
 * A failed install is the end of updating for this run: `stopped` checks,
 * downloads and installs nothing more until Zeke is opened again. Squirrel.Mac
 * may already have staged that update when it fails (it stages it, then
 * relaunches; the relaunch can fail), and from then on electron-updater's
 * `MacUpdater` and Electron's native updater both remember it was staged
 * and never stage another this run: a later install would install that
 * earlier update, not the one just confirmed. So only one install is ever
 * attempted per run. Updating also stops when an archive that changed after
 * its check cannot be deleted (see `dropChangedArchive`). A staged update still
 * installs when Zeke quits
 * (Squirrel.Mac's ShipIt waits for the app to end); it is the one the feed
 * announced moments before the attempt and Squirrel.Mac's own checks
 * accepted, and the app it installs looks for anything newer on start.
 *
 * A check or download that takes too long is interrupted, and the
 * `Updater` stops electron-updater's work with it, so nothing keeps
 * running behind the state. Handing over to Squirrel.Mac has no time
 * limit: once handed over, the update installs or fails whenever
 * Squirrel.Mac says, and until then the app shows it restarting.
 */

/** Hears about every change, to pass it on to the window. */
export class UpdatesListener extends Context.Service<
  UpdatesListener,
  { changed(view: UpdatesView): Effect.Effect<void> }
>()("@zeke/desktop/UpdatesListener") {}

/** What people read when a restart to update did not happen. */
export const notices = {
  installFailed: "Zeke could not install the update. Quit Zeke and open it again to try once more.",
  notConfirmed: "Zeke could not confirm the update. Check your connection and try again.",
  withdrawn: "That update is no longer available. Zeke will look for a newer one.",
  changed: "Zeke could not install the update. Zeke will look for it again.",
  newer: (version: string) =>
    `A newer version, Zeke ${version}, is available. Zeke is downloading it.`,
  replaced: (version: string) =>
    `That update is no longer available. Zeke is downloading Zeke ${version} instead.`,
} as const;

/** What people read when the latest check or download failed. */
export const problems = {
  check: { during: "check", sentence: "Check your connection and try again." },
  download: { during: "download", sentence: "Check your connection and try again." },
} as const satisfies Record<string, UpdateProblem>;

/** How long after start the first check waits, so it never competes with opening the window. */
export const firstCheckDelay = Duration.seconds(10);

/** How long after one check the next starts. */
export const checkInterval = Duration.hours(1);

/**
 * How often, at most, a download's progress is told to the window, so a
 * download never floods IPC.
 */
export const progressPublishInterval = Duration.millis(500);

/**
 * How long a step may take before it is interrupted and counts as failed.
 * `check` also bounds the request for the announced version's withdrawal
 * marker, which then counts as unanswered.
 * electron-updater's requests have no timeout under Electron (its socket
 * timeout waits for a `socket` event Electron's requests never send), and a
 * step that never ended would stop every later check.
 */
export const stepTimeouts = {
  check: Duration.minutes(2),
  // An archive is over 100 MB, and a connection can be slow.
  download: Duration.hours(1),
};

/** The build this run is, as the view names it: "Zeke 0.1.2 for Mac (Apple silicon)". */
export interface ThisBuild {
  readonly platform: UpdatePlatform;
  readonly chip: UpdateChip;
}

/** This build, from Node's `process.platform` and `process.arch`. */
export const thisBuildOf = (platform: string, arch: string): ThisBuild => ({
  platform:
    platform === "darwin"
      ? "mac"
      : platform === "win32"
        ? "windows"
        : platform === "linux"
          ? "linux"
          : "other",
  chip: arch === "arm64" || arch === "x64" ? arch : null,
});

/** Interrupts a step once `duration` has passed, and takes `unanswered` as its answer. */
const answerAfter =
  <B, E2>(duration: Duration.Duration, unanswered: Effect.Effect<B, E2>) =>
  <A, E, R>(step: Effect.Effect<A, E, R>) =>
    step.pipe(Effect.timeoutOrElse({ duration, orElse: () => unanswered }));

/** Interrupts a step and fails it with `UpdaterFailed` once `duration` has passed. */
const failAfter = (duration: Duration.Duration) =>
  answerAfter(duration, Effect.fail(new UpdaterFailed()));

/** A downloaded update, and what the feed announced for it. */
interface InHand {
  readonly announcement: Announcement;
  /** The archive, which electron-updater hands Squirrel.Mac at `install`. */
  readonly file: string;
}

/**
 * Where updating is. Every state that holds a downloaded archive names it
 * in `file`.
 *
 * - `checking`: asking the feed. `asked` says whether the person asked for
 *   this check (a failure then shows as a problem), `available` the version
 *   that was available before it, which stays available if the feed does
 *   not answer.
 * - `available`: the feed announced a version, not downloaded because
 *   automatic downloads are off.
 * - `verifying`: downloaded, the archive being checked by rule 3.
 * - `confirming`: a check the person asked for while `ready`, asking the
 *   feed whether it still announces the update in hand.
 * - `restarting`: reading the archive through again before an install,
 *   asking the feed the same, then handed to Squirrel.Mac.
 * - `stopped`: an install failed, or the archive changed after it was
 *   checked and could not be deleted; nothing more this run.
 */
type Progress =
  | { readonly status: "idle" | "stopped" }
  | {
      readonly status: "checking";
      readonly asked: boolean;
      readonly available: Announcement | undefined;
    }
  | { readonly status: "available" | "downloading"; readonly announcement: Announcement }
  | ({ readonly status: "verifying" | "confirming" | "ready" | "restarting" } & InHand);

interface UpdatesState {
  readonly progress: Progress;
  /** Why a restart did not happen. */
  readonly notice: string | null;
  /** What went wrong with the latest check or download. */
  readonly problem: UpdateProblem | null;
  /** When the feed last answered, in epoch milliseconds. */
  readonly lastCheckedAt: number | null;
  readonly automaticDownloads: boolean;
}

/** What the feed says now: a version to get, nothing newer, or no answer. */
type FeedAnswer =
  | { readonly kind: "version"; readonly announcement: Announcement }
  | { readonly kind: "none" }
  | { readonly kind: "unreachable" };

/** What the feed says about an update in hand: still that one, or what it says instead. */
type Reconfirmation = { readonly kind: "confirmed" } | FeedAnswer;

/**
 * The status the window sees. It shows `confirming` as `checking`: there
 * is nothing to restart into until the feed has answered; and `verifying`
 * as `downloading`: the update is not ready yet.
 */
const statusOf = ({ status }: Progress): UpdateStatus => {
  switch (status) {
    case "confirming":
      return "checking";
    case "verifying":
      return "downloading";
    default:
      return status;
  }
};

/** The newer version the state is about, if any. */
const newVersionOf = (progress: Progress): string | null => {
  if (progress.status === "checking") {
    return progress.available?.version ?? null;
  }
  return "announcement" in progress ? progress.announcement.version : null;
};

/** The view of the working service's state. */
const viewOf = (
  build: ThisBuild,
  runningVersion: string,
  current: UpdatesState,
  bytes: DownloadProgress | null,
): UpdatesView => {
  const status = statusOf(current.progress);
  const counting = status === "downloading" && bytes !== null;
  return {
    _tag: "UpdatesView",
    status,
    runningVersion,
    platform: build.platform,
    chip: build.chip,
    newVersion: newVersionOf(current.progress),
    notice: current.notice,
    problem: current.problem,
    lastCheckedAt: current.lastCheckedAt,
    receivedBytes: counting ? bytes.received : null,
    totalBytes: counting ? bytes.total : null,
    automaticDownloads: current.automaticDownloads,
  };
};

/** Why the update in hand will not install, now that the feed says `found` instead. */
const noticeInstead = (
  found: FeedAnswer & { readonly kind: "version" | "none" },
  inHand: InHand,
) => {
  if (found.kind === "none") {
    return notices.withdrawn;
  }
  const { version } = found.announcement;
  return isNewerVersion(version, inHand.announcement.version)
    ? notices.newer(version)
    : notices.replaced(version);
};

/** The update in hand of a state that holds one, without the state's other fields. */
const inHandOf = ({ announcement, file }: InHand): InHand => ({ announcement, file });

/**
 * The state of a check that starts from `idle` or `available`, or
 * `undefined` from any other state, where no check starts.
 */
const checkingFrom = (current: UpdatesState, asked: boolean): UpdatesState | undefined => {
  const { progress } = current;
  if (progress.status !== "idle" && progress.status !== "available") {
    return undefined;
  }
  const available = progress.status === "available" ? progress.announcement : undefined;
  return { ...current, progress: { status: "checking", asked, available }, notice: null };
};

/** What a check the person asked for does: start a check, re-confirm the update in hand, or nothing. */
type CheckStart =
  | { readonly kind: "check" }
  | { readonly kind: "recheck"; readonly inHand: InHand }
  | { readonly kind: "nothing" };

const makeUpdates = (build: ThisBuild) =>
  Effect.gen(function* () {
    const updater = yield* Updater;
    const listener = yield* UpdatesListener;
    const settingsFile = yield* UpdatesFile;
    const scope = yield* Effect.scope;

    const state = yield* Ref.make<UpdatesState>({
      progress: { status: "idle" },
      notice: null,
      problem: null,
      lastCheckedAt: null,
      automaticDownloads: yield* readAutomaticDownloads(settingsFile),
    });
    /** How far the download under way has come; the view shows it only while downloading. */
    const downloadProgress = yield* Ref.make<DownloadProgress | null>(null);
    // One change of the setting at a time, so the file always ends with the last one.
    const settingLock = yield* Semaphore.make(1);

    const view: Effect.Effect<UpdatesView> = Effect.all([
      Ref.get(state),
      Ref.get(downloadProgress),
    ]).pipe(
      Effect.map(([current, bytes]) => viewOf(build, updater.runningVersion, current, bytes)),
    );

    /**
     * Tells the listener the current view. A listener that dies (a window
     * whose frame is going away) changes nothing here: the state is already
     * set, and the flow that published goes on, or is still to be forked.
     */
    const publish = view.pipe(
      Effect.flatMap((current) => listener.changed(current)),
      Effect.catchDefect(() => Effect.logWarning("Telling the window about updating failed.")),
    );

    const setProgress = (progress: Progress, notice: string | null = null) =>
      Ref.update(state, (current) => ({ ...current, progress, notice })).pipe(
        Effect.andThen(publish),
      );

    /** Remembers `problem` for the view; the next `setProgress` tells the window. */
    const noteProblem = (problem: UpdateProblem) =>
      Ref.update(state, (current) => ({ ...current, problem }));

    /**
     * Asks the feed, and judges its answer by `updateRules.ts`: a version is
     * one to get only once the server said it was not withdrawn (rule 6); a
     * withdrawn one counts as nothing newer, and no answer as no feed.
     */
    const judgeFeed: Effect.Effect<FeedAnswer> = Effect.gen(function* () {
      const checked = yield* Effect.result(updater.check.pipe(failAfter(stepTimeouts.check)));
      if (Result.isFailure(checked)) {
        yield* Effect.logWarning("Checking for an update failed.");
        return { kind: "unreachable" } as const;
      }
      const announcement = checked.success;
      if (announcement === undefined) {
        return { kind: "none" } as const;
      }
      if (!isAcceptable(announcement, updater.runningVersion)) {
        yield* Effect.logWarning("The update feed announced a version or a file Zeke refuses.");
        return { kind: "none" } as const;
      }
      // Rule 6, asked afresh at every check; no answer in time says nothing either way.
      const withdrawal = yield* updater
        .withdrawal(announcement.version)
        .pipe(answerAfter(stepTimeouts.check, Effect.succeed("unknown" as const)));
      switch (withdrawal) {
        case "not-withdrawn":
          return { kind: "version", announcement } as const;
        case "withdrawn":
          yield* Effect.logWarning("The update feed announced a version that was withdrawn.");
          return { kind: "none" } as const;
        case "unknown":
          yield* Effect.logWarning("Checking whether an update was withdrawn failed.");
          return { kind: "unreachable" } as const;
      }
      return withdrawal satisfies never;
    });

    /**
     * `judgeFeed`, remembering when it was answered: an answer (a version or
     * nothing newer) moves `lastCheckedAt` and clears the problem; no
     * answer changes neither.
     */
    const askFeed: Effect.Effect<FeedAnswer> = judgeFeed.pipe(
      Effect.tap((found) =>
        found.kind === "unreachable"
          ? Effect.void
          : Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                Ref.update(state, (current) => ({ ...current, lastCheckedAt: now, problem: null })),
              ),
            ),
      ),
    );

    /**
     * Asks the feed whether it still announces exactly the archive in hand
     * (rule 4), a version the server says was not withdrawn (rule 6).
     */
    const reconfirm = (inHand: InHand): Effect.Effect<Reconfirmation> =>
      askFeed.pipe(
        Effect.map((found) =>
          found.kind === "version" &&
          isSameArchive(inHand.announcement, found.announcement, path.basename(inHand.file))
            ? { kind: "confirmed" as const }
            : found,
        ),
      );

    /** This run, as rule 3 compares an archive with it. */
    const thisApp: ThisApp = {
      appName: installedAppName,
      appId,
      startableChips: updater.startableChips,
    };

    /**
     * Reads what the archive `file` holds and judges it, with what `measure`
     * found (at least its size), by `rule`. False when it cannot be read.
     */
    const judgeArchive = <Measured extends { readonly size: number }>(
      file: string,
      measure: Effect.Effect<Measured, UpdaterFailed>,
      rule: (archive: ArchiveFacts & Measured) => boolean,
    ) =>
      Effect.all([measure, updater.readArchive(file)], { concurrency: "unbounded" }).pipe(
        Effect.map(([measured, contents]) =>
          rule({ ...measured, fileName: path.basename(file), contents }),
        ),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Rule 5: whether the file in hand is still, byte for byte, the archive
     * the feed announced, and still the app (rule 3). Only an install reads
     * it; a check leaves the file to the install.
     */
    const isUnchanged = ({ announcement, file }: InHand) =>
      judgeArchive(file, updater.measureArchive(file), (archive) =>
        isArchiveToHandOver(announcement, archive, thisApp),
      );

    /**
     * Tells the window how far the download has come, every
     * `progressPublishInterval` while it changed, until interrupted.
     */
    const publishProgress = Effect.gen(function* () {
      let published: DownloadProgress | null = null;
      return yield* Effect.forever(
        Effect.sleep(progressPublishInterval).pipe(
          Effect.andThen(Ref.get(downloadProgress)),
          Effect.flatMap((latest) => {
            if (latest === published) {
              return Effect.void;
            }
            published = latest;
            return publish;
          }),
        ),
      );
    });

    /**
     * Downloads what `announcement` names, checks the archive, and ends
     * `ready`, or `idle` with a problem when either fails. `notice` shows
     * until then.
     */
    const getVersion = (announcement: Announcement, notice: string | null) =>
      Effect.gen(function* () {
        yield* Ref.set(downloadProgress, null);
        yield* setProgress({ status: "downloading", announcement }, notice);
        const downloaded = yield* Effect.result(
          Effect.raceFirst(
            updater
              .download(announcement, (progress) => Ref.set(downloadProgress, progress))
              .pipe(failAfter(stepTimeouts.download)),
            publishProgress,
          ),
        );
        if (Result.isFailure(downloaded)) {
          yield* Effect.logWarning("Downloading an update failed.");
          yield* noteProblem(problems.download);
          return yield* setProgress({ status: "idle" });
        }
        const { file, size } = downloaded.success;
        yield* setProgress({ status: "verifying", announcement, file }, notice);
        const accepted = yield* judgeArchive(file, Effect.succeed({ size }), (archive) =>
          isAnnouncedArchive(announcement, archive, thisApp),
        );
        if (!accepted) {
          yield* updater.discard(file);
          yield* Effect.logWarning("A downloaded update was not the app it announced.");
          yield* noteProblem(problems.download);
          return yield* setProgress({ status: "idle" });
        }
        return yield* setProgress({ status: "ready", announcement, file });
      });

    /**
     * Follows what the feed answered: a version to download, or to show as
     * `available` while automatic downloads are off and the flow does not
     * force a download; or nothing to do.
     */
    const followFeed = (
      found: FeedAnswer & { readonly kind: "version" | "none" },
      notice: string | null,
      forceDownload: boolean,
    ) =>
      Effect.gen(function* () {
        if (found.kind === "none") {
          return yield* setProgress({ status: "idle" }, notice);
        }
        const { automaticDownloads } = yield* Ref.get(state);
        return yield* automaticDownloads || forceDownload
          ? getVersion(found.announcement, notice)
          : setProgress({ status: "available", announcement: found.announcement }, notice);
      });

    /** Lets go of the update in hand, which the feed no longer announces, and follows the feed. */
    const replaceInHand = (
      inHand: InHand,
      found: FeedAnswer & { readonly kind: "version" | "none" },
      notice: string | null,
      forceDownload: boolean,
    ) =>
      updater
        .discard(inHand.file)
        .pipe(
          Effect.andThen(
            Effect.logWarning("The update in hand is no longer the one the feed announces."),
          ),
          Effect.andThen(followFeed(found, notice, forceDownload)),
        );

    /**
     * A check, in `checking`. Without an answer it goes back to `available`
     * when a version was available before, else to `idle`, and shows a
     * problem when the person asked for it. `notice` shows until the check
     * ends.
     */
    const runCheck = (notice: string | null, forceDownload: boolean) =>
      Effect.gen(function* () {
        const found = yield* askFeed;
        if (found.kind !== "unreachable") {
          return yield* followFeed(found, notice, forceDownload);
        }
        const { progress } = yield* Ref.get(state);
        const checking = progress.status === "checking" ? progress : undefined;
        if (checking?.asked === true) {
          yield* noteProblem(problems.check);
        }
        return yield* checking?.available === undefined
          ? setProgress({ status: "idle" }, notice)
          : setProgress({ status: "available", announcement: checking.available }, notice);
      });

    /**
     * Lets go of an update in hand whose file changed after it was checked
     * (rule 5); Squirrel.Mac was handed nothing. Updating then starts again
     * from the feed, asked afresh (rule 6), as a check does, downloading
     * what it finds whatever the setting: the person asked to update. A
     * file that cannot be deleted stops updating for this run:
     * electron-updater hands a file it downloaded this run straight back
     * while it exists, without reading it, so no download could replace it
     * until Zeke starts again (and then it checks the file's SHA-512 before
     * reusing it).
     */
    const dropChangedArchive = (inHand: InHand) =>
      Effect.gen(function* () {
        const deleted = yield* updater.discard(inHand.file);
        yield* Effect.logWarning("The update in hand changed after it was checked.");
        if (!deleted) {
          return yield* setProgress({ status: "stopped" }, notices.installFailed);
        }
        yield* setProgress(
          { status: "checking", asked: false, available: undefined },
          notices.changed,
        );
        return yield* runCheck(notices.changed, true);
      });

    /**
     * A check the person asked for while an update is ready: is it still
     * the one to install? A version the feed announces instead follows the
     * setting, as any check does.
     */
    const recheck = (inHand: InHand) =>
      Effect.gen(function* () {
        const found = yield* reconfirm(inHand);
        switch (found.kind) {
          case "confirmed":
            return yield* setProgress({ status: "ready", ...inHand });
          case "unreachable":
            yield* noteProblem(problems.check);
            return yield* setProgress({ status: "ready", ...inHand });
          case "none":
          case "version":
            return yield* replaceInHand(inHand, found, null, false);
        }
        return found satisfies never;
      });

    /**
     * An install: reads the archive in hand through again (rule 5), then, as
     * the last step, asks the feed whether it still announces it (rules 4
     * and 6), and only then hands it to Squirrel.Mac. Whenever the app does
     * not quit, the view's notice says why; on success the app quits during
     * the hand-over. A failure ends updating for this run (see the top of
     * this file). A version the feed announces instead is downloaded
     * whatever the setting: the person asked to update.
     */
    const install = (inHand: InHand) =>
      Effect.gen(function* () {
        if (!(yield* isUnchanged(inHand))) {
          return yield* dropChangedArchive(inHand);
        }
        const found = yield* reconfirm(inHand);
        switch (found.kind) {
          case "confirmed": {
            // A failure, however late, returns here (see the top of this file).
            yield* Effect.exit(updater.install);
            yield* Effect.logWarning("Installing an update failed.");
            yield* updater.discard(inHand.file);
            return yield* setProgress({ status: "stopped" }, notices.installFailed);
          }
          case "unreachable":
            return yield* setProgress({ status: "ready", ...inHand }, notices.notConfirmed);
          case "none":
          case "version":
            return yield* replaceInHand(inHand, found, noticeInstead(found, inHand), true);
        }
        return found satisfies never;
      });

    /**
     * After a flow died: deletes the archive the state holds, if any, and
     * goes back to `idle`; or, from `restarting`, to `stopped`: nothing
     * tells whether it died before the hand-over to Squirrel.Mac (while
     * reading the archive through, say) or after it, so it stops for the
     * run. A flow is never in `stopped` when it dies: entering it is its
     * last step, and `publish` cannot die.
     */
    const recoverFromDefect = Effect.gen(function* () {
      const { progress } = yield* Ref.get(state);
      if ("file" in progress) {
        yield* updater.discard(progress.file);
      }
      return yield* progress.status === "restarting"
        ? setProgress({ status: "stopped" }, notices.installFailed)
        : setProgress({ status: "idle" });
    });

    /**
     * Runs `flow` in the background. Should it die, nothing stays stuck
     * (`recoverFromDefect`). Interruption (the app quitting) is not caught:
     * that is how a successful install ends. Only one flow runs at a time,
     * so the state is the dying flow's.
     */
    const forkGuarded = (flow: Effect.Effect<unknown>) =>
      Effect.forkIn(
        flow.pipe(
          Effect.catchDefect(() =>
            Effect.logWarning("Updating stopped unexpectedly.").pipe(
              Effect.andThen(recoverFromDefect),
            ),
          ),
        ),
        scope,
      );

    /** A check that starts on its own, from `idle` or `available` only. */
    const periodicCheck = Effect.gen(function* () {
      const starts = yield* Ref.modify(state, (current): readonly [boolean, UpdatesState] => {
        const next = checkingFrom(current, false);
        return next === undefined ? [false, current] : [true, next];
      });
      if (starts) {
        yield* publish;
        yield* forkGuarded(runCheck(null, false));
      }
    });

    /**
     * A check the person asked for: starts a check from `idle` or
     * `available`, confirms the update in hand from `ready`, or, while a
     * check runs, marks it as asked for, so a failure shows. Anything else
     * (downloading, restarting, stopped) starts nothing.
     */
    const checkNow = Effect.gen(function* () {
      const start = yield* Ref.modify(state, (current): readonly [CheckStart, UpdatesState] => {
        const { progress } = current;
        switch (progress.status) {
          case "idle":
          case "available": {
            const next = checkingFrom(current, true);
            return next === undefined ? [{ kind: "nothing" }, current] : [{ kind: "check" }, next];
          }
          case "ready":
            return [
              { kind: "recheck", inHand: inHandOf(progress) },
              {
                ...current,
                progress: { status: "confirming", ...inHandOf(progress) },
                notice: null,
              },
            ];
          case "checking":
            return [{ kind: "nothing" }, { ...current, progress: { ...progress, asked: true } }];
          case "confirming":
          case "downloading":
          case "verifying":
          case "restarting":
          case "stopped":
            return [{ kind: "nothing" }, current];
        }
        return progress satisfies never;
      });
      if (start.kind === "check") {
        yield* publish;
        yield* forkGuarded(runCheck(null, false));
      } else if (start.kind === "recheck") {
        yield* publish;
        yield* forkGuarded(recheck(start.inHand));
      }
    });

    /**
     * Downloads the version `available` shows: a whole check again, so the
     * feed and the withdrawal marker are asked afresh (rules 1, 2 and 6),
     * with the download forced for this one flow. It downloads what the
     * feed announces now, which may be newer, or nothing if it no longer
     * announces one. From any other state it does nothing.
     */
    const downloadAvailable = Effect.gen(function* () {
      const starts = yield* Ref.modify(state, (current): readonly [boolean, UpdatesState] => {
        const next =
          current.progress.status === "available" ? checkingFrom(current, true) : undefined;
        return next === undefined ? [false, current] : [true, next];
      });
      if (starts) {
        yield* publish;
        yield* forkGuarded(runCheck(null, true));
      }
    });

    /**
     * Turns automatic downloads on or off, and remembers it. Turning them on
     * while a version is available downloads it (`downloadAvailable`);
     * turning them off never stops a download under way.
     */
    const setAutomaticDownloads = (on: boolean) =>
      Effect.gen(function* () {
        yield* Ref.update(state, (current) => ({ ...current, automaticDownloads: on }));
        yield* writeAutomaticDownloads(settingsFile, on);
        yield* publish;
        if (on) {
          yield* downloadAvailable;
        }
      }).pipe(Semaphore.withPermit(settingLock));

    /**
     * Moves a ready update to `restarting` and installs it in the
     * background. Does nothing when no update is ready (one restarting was
     * asked for already).
     */
    const installUpdate = Effect.gen(function* () {
      const inHand = yield* Ref.modify(
        state,
        (current): readonly [InHand | undefined, UpdatesState] =>
          current.progress.status === "ready"
            ? [
                inHandOf(current.progress),
                {
                  ...current,
                  progress: { status: "restarting", ...inHandOf(current.progress) },
                  notice: null,
                },
              ]
            : [undefined, current],
      );
      if (inHand === undefined) {
        return;
      }
      yield* publish;
      yield* forkGuarded(install(inHand));
    });

    yield* Effect.forkIn(
      Effect.sleep(firstCheckDelay).pipe(
        Effect.andThen(
          Effect.forever(periodicCheck.pipe(Effect.andThen(Effect.sleep(checkInterval)))),
        ),
      ),
      scope,
    );

    return Updates.of({
      view,
      installUpdate,
      checkNow,
      downloadAvailable,
      setAutomaticDownloads,
    });
  });

export class Updates extends Context.Service<
  Updates,
  {
    readonly view: Effect.Effect<UpdatesView>;
    /** Restarts to install the update that is ready; does nothing when none is. */
    readonly installUpdate: Effect.Effect<void>;
    /** A check the person asked for; it returns once started, and the view says how it ends. */
    readonly checkNow: Effect.Effect<void>;
    /** Downloads the version available; does nothing when none is. */
    readonly downloadAvailable: Effect.Effect<void>;
    /** Turns automatic downloads on or off for this computer. */
    setAutomaticDownloads(on: boolean): Effect.Effect<void>;
  }
>()("@zeke/desktop/Updates") {
  static readonly layer = (build: ThisBuild) => Layer.effect(Updates, makeUpdates(build));

  /** For a run that never updates itself: it checks nothing and says so. */
  static readonly inert = (runningVersion: string, build: ThisBuild) =>
    Layer.succeed(
      Updates,
      Updates.of({
        view: Effect.succeed({
          _tag: "UpdatesView",
          status: "unavailable",
          runningVersion,
          platform: build.platform,
          chip: build.chip,
          newVersion: null,
          notice: null,
          problem: null,
          lastCheckedAt: null,
          receivedBytes: null,
          totalBytes: null,
          automaticDownloads: true,
        }),
        installUpdate: Effect.void,
        checkNow: Effect.void,
        downloadAvailable: Effect.void,
        setAutomaticDownloads: () => Effect.void,
      }),
    );
}
