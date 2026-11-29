import type { UpdatesView, UpdateStatus } from "@zeke/shared";
import { Context, Deferred, Duration, Effect, Layer, Ref, Result } from "effect";
import path from "node:path";
import { appId, installedAppName } from "../appIdentity.ts";
import { Updater, UpdaterFailed } from "./updater.ts";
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

/**
 * Updating the installed app on macOS. Only an installed release on macOS
 * has this service's working layer; every other run has `Updates.inert`,
 * which asks nothing of anyone (`electronServices.ts` chooses).
 *
 * About ten seconds after start, then every four hours, it asks the feed
 * whether there is a newer version. It accepts one only by the rules of
 * `updateRules.ts`, downloads it in the background, checks the archive,
 * and then says it is ready. Nothing restarts by itself: only
 * an install, which the person starts from the window or the menu, reads
 * the file through again (`isUnchanged`), then asks the feed once more
 * (`reconfirm`) and, if it still announces that archive, hands the update
 * to Squirrel.Mac (which checks it again) and quits.
 *
 * A periodic check starts only from `idle`. Check for Updates… also starts
 * from `ready`: the update in hand stays held, `confirming`, while the
 * feed is asked whether it still announces it. A failed check or download
 * is quiet: it goes back to where it started, logs a fixed sentence and
 * waits for the next one. Every path that lets go of an update in hand
 * deletes its archive, and a flow that dies deletes whatever archive the
 * state holds (`forkGuarded`). What the person asked for (an install, or a
 * check from the menu) always tells them how it ended.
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

/** What a check the person asked for found. */
export type CheckAnswer =
  | { readonly kind: "up-to-date"; readonly runningVersion: string }
  | { readonly kind: "downloading"; readonly version: string }
  | { readonly kind: "ready"; readonly version: string }
  | { readonly kind: "restarting"; readonly version: string }
  | { readonly kind: "failed" }
  | { readonly kind: "stopped" };

/** Tells the person, from the menu, what they asked for came to. */
export class UpdatePrompt extends Context.Service<
  UpdatePrompt,
  {
    /** Shows `answer`; resolves to whether the person chose to restart to update now. */
    answerCheck(answer: CheckAnswer): Effect.Effect<boolean>;
    /** Says why the restart they chose did not happen, in one of `notices`' sentences. */
    tellNotRestarted(notice: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/UpdatePrompt") {}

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

/** How long after start the first check waits, so it never competes with opening the window. */
export const firstCheckDelay = Duration.seconds(10);

/** How long after one check the next starts. */
export const checkInterval = Duration.hours(4);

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
 * Where updating is. A check's answer, which the menu may be waiting for,
 * is in `answer` until it is settled. Every state that holds a downloaded
 * archive names it in `file`.
 *
 * - `verifying`: downloaded, the archive being checked by rule 3.
 * - `confirming`: Check for Updates… while `ready`, asking the feed
 *   whether it still announces the update in hand.
 * - `restarting`: reading the archive through again before an install,
 *   asking the feed the same, then handed to Squirrel.Mac.
 * - `stopped`: an install failed, or the archive changed after it was
 *   checked and could not be deleted; nothing more this run.
 */
type Progress =
  | { readonly status: "idle" | "stopped" }
  | { readonly status: "checking"; readonly answer: Deferred.Deferred<CheckAnswer> }
  | { readonly status: "downloading"; readonly announcement: Announcement }
  | ({ readonly status: "verifying" | "ready" | "restarting" } & InHand)
  | ({ readonly status: "confirming"; readonly answer: Deferred.Deferred<CheckAnswer> } & InHand);

interface UpdatesState {
  readonly progress: Progress;
  readonly notice: string | null;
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
const statusOf = ({ status }: Progress | { readonly status: "unavailable" }): UpdateStatus => {
  switch (status) {
    case "confirming":
      return "checking";
    case "verifying":
      return "downloading";
    default:
      return status;
  }
};

/** The view of `progress`, for the working service and the inert one alike. */
const viewOf = (
  runningVersion: string,
  progress: Progress | { readonly status: "unavailable" },
  notice: string | null,
): UpdatesView => ({
  _tag: "UpdatesView",
  status: statusOf(progress),
  runningVersion,
  newVersion: "announcement" in progress ? progress.announcement.version : null,
  notice,
});

/** What a check the person asked for tells them about `found`. */
const answerFor = (found: FeedAnswer, runningVersion: string): CheckAnswer => {
  switch (found.kind) {
    case "version":
      return { kind: "downloading", version: found.announcement.version };
    case "none":
      return { kind: "up-to-date", runningVersion };
    case "unreachable":
      return { kind: "failed" };
  }
  // A new kind of answer fails to compile here until it has a case above.
  return found satisfies never;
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

/** The state of a check from `idle` whose answer arrives in `answer`. */
const checking = (answer: Deferred.Deferred<CheckAnswer>): UpdatesState => ({
  progress: { status: "checking", answer },
  notice: null,
});

/** Tells whoever waits on `answer` that the check failed. */
const failed = (answer: Deferred.Deferred<CheckAnswer>) =>
  Deferred.succeed(answer, { kind: "failed" });

/**
 * What a check from the menu does: start a check, re-confirm the update
 * in hand, wait for the check under way, or answer what is known already.
 */
type CheckStart =
  | { readonly kind: "check" }
  | { readonly kind: "recheck"; readonly inHand: InHand }
  | { readonly kind: "wait"; readonly answer: Deferred.Deferred<CheckAnswer> }
  | { readonly kind: "known"; readonly answer: CheckAnswer };

const makeUpdates = Effect.gen(function* () {
  const updater = yield* Updater;
  const listener = yield* UpdatesListener;
  const prompt = yield* UpdatePrompt;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<UpdatesState>({ progress: { status: "idle" }, notice: null });

  const view: Effect.Effect<UpdatesView> = Ref.get(state).pipe(
    Effect.map(({ progress, notice }) => viewOf(updater.runningVersion, progress, notice)),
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
    Ref.set(state, { progress, notice }).pipe(Effect.andThen(publish));

  /**
   * Asks the feed, and judges its answer by `updateRules.ts`: a version is
   * one to get only once the server said it was not withdrawn (rule 6); a
   * withdrawn one counts as nothing newer, and no answer as no feed.
   */
  const askFeed: Effect.Effect<FeedAnswer> = Effect.gen(function* () {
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
   * it; a check from the menu leaves the file to the install.
   */
  const isUnchanged = ({ announcement, file }: InHand) =>
    judgeArchive(file, updater.measureArchive(file), (archive) =>
      isArchiveToHandOver(announcement, archive, thisApp),
    );

  /**
   * Downloads what `announcement` names, checks the archive, and ends
   * `ready`, or `idle` when either fails. `notice` shows until then.
   */
  const getVersion = (announcement: Announcement, notice: string | null) =>
    Effect.gen(function* () {
      yield* setProgress({ status: "downloading", announcement }, notice);
      const downloaded = yield* Effect.result(
        updater.download(announcement).pipe(failAfter(stepTimeouts.download)),
      );
      if (Result.isFailure(downloaded)) {
        yield* Effect.logWarning("Downloading an update failed.");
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
        return yield* setProgress({ status: "idle" });
      }
      return yield* setProgress({ status: "ready", announcement, file });
    });

  /** Follows what the feed says: a version to download, or nothing to do. */
  const followFeed = (found: FeedAnswer, notice: string | null) =>
    found.kind === "version"
      ? getVersion(found.announcement, notice)
      : setProgress({ status: "idle" }, notice);

  /** Lets go of the update in hand, which the feed no longer announces, and follows the feed. */
  const replaceInHand = (inHand: InHand, found: FeedAnswer, notice: string | null) =>
    updater
      .discard(inHand.file)
      .pipe(
        Effect.andThen(
          Effect.logWarning("The update in hand is no longer the one the feed announces."),
        ),
        Effect.andThen(followFeed(found, notice)),
      );

  /**
   * A check, in `checking` with `answer`. `answer` is settled as soon as it
   * is known, before any download. `notice` shows until the check ends.
   */
  const runCheck = (answer: Deferred.Deferred<CheckAnswer>, notice: string | null = null) =>
    Effect.gen(function* () {
      const found = yield* askFeed;
      yield* Deferred.succeed(answer, answerFor(found, updater.runningVersion));
      return yield* followFeed(found, notice);
    });

  /**
   * Lets go of an update in hand whose file changed after it was checked
   * (rule 5); Squirrel.Mac was handed nothing. Updating then starts again
   * from the feed, asked afresh (rule 6), as a check does. A file that
   * cannot be deleted stops updating for this run: electron-updater hands a
   * file it downloaded this run straight back while it exists, without
   * reading it, so no download could replace it until Zeke starts again
   * (and then it checks the file's SHA-512 before reusing it).
   */
  const dropChangedArchive = (inHand: InHand, notRestarted: Deferred.Deferred<string>) =>
    Effect.gen(function* () {
      const deleted = yield* updater.discard(inHand.file);
      yield* Effect.logWarning("The update in hand changed after it was checked.");
      if (!deleted) {
        yield* setProgress({ status: "stopped" }, notices.installFailed);
        return yield* Deferred.succeed(notRestarted, notices.installFailed);
      }
      const answer = yield* Deferred.make<CheckAnswer>();
      yield* setProgress({ status: "checking", answer }, notices.changed);
      yield* Deferred.succeed(notRestarted, notices.changed);
      return yield* runCheck(answer, notices.changed);
    });

  /** Check for Updates… while an update is ready: is it still the one to install? */
  const recheck = (inHand: InHand, answer: Deferred.Deferred<CheckAnswer>) =>
    Effect.gen(function* () {
      const found = yield* reconfirm(inHand);
      switch (found.kind) {
        case "confirmed":
          yield* setProgress({ status: "ready", ...inHand });
          return yield* Deferred.succeed(answer, {
            kind: "ready",
            version: inHand.announcement.version,
          });
        case "unreachable":
          yield* setProgress({ status: "ready", ...inHand });
          return yield* Deferred.succeed(answer, { kind: "failed" });
        case "none":
        case "version":
          yield* Deferred.succeed(answer, answerFor(found, updater.runningVersion));
          return yield* replaceInHand(inHand, found, null);
      }
      return found satisfies never;
    });

  /**
   * An install: reads the archive in hand through again (rule 5), then, as
   * the last step, asks the feed whether it still announces it (rules 4
   * and 6), and only then hands it to Squirrel.Mac. Whenever the app does
   * not quit, `notRestarted` gets the sentence that says why; on success
   * the app quits during the hand-over. A failure ends updating for this
   * run (see the top of this file).
   */
  const install = (inHand: InHand, notRestarted: Deferred.Deferred<string>) =>
    Effect.gen(function* () {
      if (!(yield* isUnchanged(inHand))) {
        return yield* dropChangedArchive(inHand, notRestarted);
      }
      const found = yield* reconfirm(inHand);
      switch (found.kind) {
        case "confirmed": {
          // A failure, however late, returns here (see the top of this file).
          yield* Effect.exit(updater.install);
          yield* Effect.logWarning("Installing an update failed.");
          yield* updater.discard(inHand.file);
          yield* setProgress({ status: "stopped" }, notices.installFailed);
          return yield* Deferred.succeed(notRestarted, notices.installFailed);
        }
        case "unreachable":
          yield* setProgress({ status: "ready", ...inHand }, notices.notConfirmed);
          return yield* Deferred.succeed(notRestarted, notices.notConfirmed);
        case "none":
        case "version": {
          const notice = noticeInstead(found, inHand);
          yield* Deferred.succeed(notRestarted, notice);
          return yield* replaceInHand(inHand, found, notice);
        }
      }
      return found satisfies never;
    });

  /**
   * After a flow died: deletes the archive the state holds, if any, tells
   * whoever waits on the state's check answer that it failed, and goes back
   * to `idle`; or, from `restarting`, to `stopped`: nothing tells
   * whether it died before the hand-over to Squirrel.Mac (while reading the
   * archive through, say) or after it, so it stops for the run.
   * A flow is never in `stopped` when it dies: entering it is its last step,
   * and `publish` cannot die.
   */
  const recoverFromDefect = Effect.gen(function* () {
    const { progress } = yield* Ref.get(state);
    if ("file" in progress) {
      yield* updater.discard(progress.file);
    }
    if ("answer" in progress) {
      yield* failed(progress.answer);
    }
    return yield* progress.status === "restarting"
      ? setProgress({ status: "stopped" }, notices.installFailed)
      : setProgress({ status: "idle" });
  });

  /**
   * Runs `flow` in the background. Should it die, nothing stays stuck
   * (`recoverFromDefect`), and whoever waits hears `settle`. Interruption
   * (the app quitting) is not caught: that is how a successful install
   * ends. Only one flow runs at a time, so the state is the dying flow's.
   */
  const forkGuarded = (flow: Effect.Effect<unknown>, settle: Effect.Effect<unknown>) =>
    Effect.forkIn(
      flow.pipe(
        Effect.catchDefect(() =>
          Effect.logWarning("Updating stopped unexpectedly.").pipe(
            Effect.andThen(recoverFromDefect),
            Effect.andThen(settle),
          ),
        ),
      ),
      scope,
    );

  /** Starts a check from `idle`; the periodic checks start only this. */
  const startCheck = (answer: Deferred.Deferred<CheckAnswer>) =>
    publish.pipe(Effect.andThen(forkGuarded(runCheck(answer), failed(answer))));

  const periodicCheck = Effect.gen(function* () {
    const answer = yield* Deferred.make<CheckAnswer>();
    const starts = yield* Ref.modify(state, (current): readonly [boolean, UpdatesState] =>
      current.progress.status === "idle" ? [true, checking(answer)] : [false, current],
    );
    if (starts) {
      yield* startCheck(answer);
    }
  });

  /**
   * Check for Updates…: starts a check from `idle`, confirms the update in
   * hand from `ready`, or answers from what is under way (or, `stopped`,
   * that nothing more happens this run). Returns where the answer arrives.
   */
  const beginMenuCheck = Effect.gen(function* () {
    const answer = yield* Deferred.make<CheckAnswer>();
    const start = yield* Ref.modify(state, (current): readonly [CheckStart, UpdatesState] => {
      const { progress } = current;
      switch (progress.status) {
        case "idle":
          return [{ kind: "check" }, checking(answer)];
        case "ready":
          return [
            { kind: "recheck", inHand: inHandOf(progress) },
            { progress: { status: "confirming", answer, ...inHandOf(progress) }, notice: null },
          ];
        case "checking":
        case "confirming":
          return [{ kind: "wait", answer: progress.answer }, current];
        case "downloading":
        case "verifying":
          return [
            {
              kind: "known",
              answer: { kind: "downloading", version: progress.announcement.version },
            },
            current,
          ];
        case "restarting":
          return [
            {
              kind: "known",
              answer: { kind: "restarting", version: progress.announcement.version },
            },
            current,
          ];
        case "stopped":
          return [{ kind: "known", answer: { kind: "stopped" } }, current];
      }
      return progress satisfies never;
    });
    switch (start.kind) {
      case "check":
        yield* startCheck(answer);
        return answer;
      case "recheck":
        yield* publish;
        yield* forkGuarded(recheck(start.inHand, answer), failed(answer));
        return answer;
      case "wait":
        return start.answer;
      case "known":
        yield* Deferred.succeed(answer, start.answer);
        return answer;
    }
    return start satisfies never;
  });

  /**
   * Moves a ready update to `restarting` and installs it in the background.
   * Returns where the sentence arrives should the app not restart, or
   * `undefined` when no update was ready (one restarting was asked for
   * already).
   */
  const beginInstall = Effect.gen(function* () {
    const notRestarted = yield* Deferred.make<string>();
    const inHand = yield* Ref.modify(
      state,
      (current): readonly [InHand | undefined, UpdatesState] =>
        current.progress.status === "ready"
          ? [
              inHandOf(current.progress),
              { progress: { status: "restarting", ...inHandOf(current.progress) }, notice: null },
            ]
          : [undefined, current],
    );
    if (inHand === undefined) {
      return undefined;
    }
    yield* publish;
    yield* forkGuarded(
      install(inHand, notRestarted),
      Deferred.succeed(notRestarted, notices.installFailed),
    );
    return notRestarted;
  });

  const checkFromMenu = Effect.gen(function* () {
    const answer = yield* Deferred.await(yield* beginMenuCheck);
    if (!(yield* prompt.answerCheck(answer))) {
      return;
    }
    const notRestarted = yield* beginInstall;
    if (notRestarted !== undefined) {
      yield* prompt.tellNotRestarted(yield* Deferred.await(notRestarted));
    }
  });

  yield* Effect.forkIn(
    Effect.sleep(firstCheckDelay).pipe(
      Effect.andThen(
        Effect.forever(periodicCheck.pipe(Effect.andThen(Effect.sleep(checkInterval)))),
      ),
    ),
    scope,
  );

  return Updates.of({ view, installUpdate: Effect.asVoid(beginInstall), checkFromMenu });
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
