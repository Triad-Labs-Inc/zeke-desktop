import type { UpdatesView } from "@zeke/shared";
import { type MacChip, macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { Context, Deferred, Duration, Effect, Layer, Ref, Result, Schema } from "effect";
import path from "node:path";
import { appId, installedAppName } from "../appIdentity.ts";
import {
  type Announcement,
  hasAnnouncedSize,
  holdsOnlyTheApp,
  isAcceptable,
  isAnnouncedApp,
  isNewerVersion,
  machOChip,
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
 * an install, which the person starts from the window or the menu, asks
 * the feed once more (`reconfirm`) and, if it still announces that
 * version, hands the update to Squirrel.Mac (which checks it again) and
 * quits.
 *
 * A periodic check starts only from `idle`. Check for Updates… also starts
 * from `ready`: the update in hand stays held, `confirming`, while the
 * feed is asked whether it still announces it. A failed check or download
 * is quiet: it goes back to where it started, logs a fixed sentence and
 * waits for the next one. Every path that lets go of an update in hand
 * deletes its archive. What the person asked for (an install, or a check
 * from the menu) always tells them how it ended.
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
  /** The app's main executable (`executableEntry`). */
  readonly executable: Uint8Array;
}

/** A downloaded archive: the very file Squirrel.Mac is handed at `install`, and its size. */
export interface DownloadedArchive {
  readonly file: string;
  readonly bytes: number;
}

/** electron-updater and the archive tools, behind the calls this service makes. */
export class Updater extends Context.Service<
  Updater,
  {
    /** The version running now. */
    readonly runningVersion: string;
    /** The chips whose app this run can start (`startableChips`). */
    readonly startableChips: ReadonlyArray<MacChip>;
    /**
     * Asks the feed for the newest version: `undefined` when electron-updater
     * found none newer, or there is no feed. It fails only when the feed
     * could not be read. Interrupting it stops the request.
     */
    readonly check: Effect.Effect<Announcement | undefined, UpdaterFailed>;
    /**
     * Downloads the version `check` just found. Interrupting it stops the
     * transfer, and returns once electron-updater has let go of it.
     */
    readonly download: Effect.Effect<DownloadedArchive, UpdaterFailed>;
    /** Lists a downloaded archive and reads its app's `Info.plist` and main executable. */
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
  | { readonly kind: "restarting"; readonly version: string }
  | { readonly kind: "failed" };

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
  installFailed: "Zeke could not install the update. It will try again later.",
  notConfirmed: "Zeke could not confirm the update. Check your connection and try again.",
  withdrawn: "That update is no longer available. Zeke will look for a newer one.",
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

/** A downloaded and checked update. */
interface InHand {
  readonly version: string;
  /** The archive, which electron-updater hands Squirrel.Mac at `install`. */
  readonly file: string;
}

/**
 * Where updating is. A check's answer, which the menu may be waiting for,
 * is in `answer` until it is settled.
 *
 * - `confirming`: Check for Updates… while `ready`, asking the feed
 *   whether it still announces the update in hand.
 * - `restarting`: asking the feed the same before an install, then handed
 *   to Squirrel.Mac.
 */
type Progress =
  | { readonly status: "idle" }
  | { readonly status: "checking"; readonly answer: Deferred.Deferred<CheckAnswer> }
  | { readonly status: "downloading"; readonly version: string }
  | ({ readonly status: "ready" | "restarting" } & InHand)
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
 * The view of `progress`, for the working service and the inert one alike.
 * The window shows `confirming` as `checking`: there is nothing to restart
 * into until the feed has answered.
 */
const viewOf = (
  runningVersion: string,
  progress: Progress | { readonly status: "unavailable" },
  notice: string | null,
): UpdatesView => ({
  _tag: "UpdatesView",
  status: progress.status === "confirming" ? "checking" : progress.status,
  runningVersion,
  newVersion: "version" in progress ? progress.version : null,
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
  return isNewerVersion(version, inHand.version)
    ? notices.newer(version)
    : notices.replaced(version);
};

/** The update in hand of a state that holds one, without the state's other fields. */
const inHandOf = ({ version, file }: InHand): InHand => ({ version, file });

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

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  const setProgress = (progress: Progress, notice: string | null = null) =>
    Ref.set(state, { progress, notice }).pipe(Effect.andThen(publish));

  /** Asks the feed, and judges its answer by `updateRules.ts`. */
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
    if (!isAcceptable(announcement, updater.runningVersion, macUpdateFeedUrl)) {
      yield* Effect.logWarning("The update feed announced a version or a file Zeke refuses.");
      return { kind: "none" } as const;
    }
    return { kind: "version", announcement } as const;
  });

  /** Asks the feed whether it still announces exactly the update in hand. */
  const reconfirm = (inHand: InHand): Effect.Effect<Reconfirmation> =>
    askFeed.pipe(
      Effect.map((found) =>
        found.kind === "version" && found.announcement.version === inHand.version
          ? { kind: "confirmed" as const }
          : found,
      ),
    );

  /** Whether `downloaded` is the app `announcement` names, by `updateRules.ts`. */
  const isAnnouncedArchive = (downloaded: DownloadedArchive, announcement: Announcement) =>
    updater.readArchive(downloaded.file).pipe(
      Effect.map(
        ({ entries, infoPlist, executable }) =>
          hasAnnouncedSize(announcement, path.basename(downloaded.file), downloaded.bytes) &&
          holdsOnlyTheApp(entries, installedAppName) &&
          isAnnouncedApp(infoPlist, announcement.version, appId) &&
          updater.startableChips.some((chip) => chip === machOChip(executable)),
      ),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Downloads what `announcement` names, checks the archive, and ends
   * `ready`, or `idle` when either fails. `notice` shows until then.
   */
  const getVersion = (announcement: Announcement, notice: string | null) =>
    Effect.gen(function* () {
      const { version } = announcement;
      yield* setProgress({ status: "downloading", version }, notice);
      const downloaded = yield* Effect.result(
        updater.download.pipe(failAfter(stepTimeouts.download)),
      );
      if (Result.isFailure(downloaded)) {
        yield* Effect.logWarning("Downloading an update failed.");
        return yield* setProgress({ status: "idle" });
      }
      const { file } = downloaded.success;
      if (!(yield* isAnnouncedArchive(downloaded.success, announcement))) {
        yield* updater.discard(file);
        yield* Effect.logWarning("A downloaded update was not the app it announced.");
        return yield* setProgress({ status: "idle" });
      }
      return yield* setProgress({ status: "ready", version, file });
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

  /** A check from `idle`. `answer` is settled as soon as it is known, before any download. */
  const runCheck = (answer: Deferred.Deferred<CheckAnswer>) =>
    Effect.gen(function* () {
      const found = yield* askFeed;
      yield* Deferred.succeed(answer, answerFor(found, updater.runningVersion));
      return yield* followFeed(found, null);
    });

  /** Check for Updates… while an update is ready: is it still the one to install? */
  const recheck = (inHand: InHand, answer: Deferred.Deferred<CheckAnswer>) =>
    Effect.gen(function* () {
      const found = yield* reconfirm(inHand);
      switch (found.kind) {
        case "confirmed":
        case "unreachable":
          yield* setProgress({ status: "ready", ...inHand });
          return yield* Deferred.succeed(
            answer,
            found.kind === "confirmed"
              ? { kind: "ready", version: inHand.version }
              : { kind: "failed" },
          );
        case "none":
        case "version":
          yield* Deferred.succeed(answer, answerFor(found, updater.runningVersion));
          return yield* replaceInHand(inHand, found, null);
      }
      return found satisfies never;
    });

  /**
   * An install: hands the update in hand to Squirrel.Mac if the feed still
   * announces it. Whenever the app does not quit, `notRestarted` gets the
   * sentence that says why; on success the app quits during the hand-over.
   */
  const install = (inHand: InHand, notRestarted: Deferred.Deferred<string>) =>
    Effect.gen(function* () {
      const found = yield* reconfirm(inHand);
      switch (found.kind) {
        case "confirmed": {
          // A failure, however late, returns here.
          yield* Effect.exit(updater.install);
          yield* Effect.logWarning("Installing an update failed.");
          yield* updater.discard(inHand.file);
          yield* setProgress({ status: "idle" }, notices.installFailed);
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
   * Runs `flow` in the background. Should it die, nothing stays stuck: the
   * update in hand, if any, is let go of, the state goes back to `idle`,
   * and whoever waits hears `settle`. Interruption (the app quitting) is
   * not caught: that is how a successful install ends.
   */
  const forkGuarded = (
    flow: Effect.Effect<unknown>,
    inHand: InHand | undefined,
    settle: Effect.Effect<unknown>,
  ) =>
    Effect.forkIn(
      flow.pipe(
        Effect.catchDefect(() =>
          Effect.logWarning("Updating stopped unexpectedly.").pipe(
            Effect.andThen(inHand === undefined ? Effect.void : updater.discard(inHand.file)),
            Effect.andThen(setProgress({ status: "idle" })),
            Effect.andThen(settle),
          ),
        ),
      ),
      scope,
    );

  /** Starts a check from `idle`; the periodic checks start only this. */
  const startCheck = (answer: Deferred.Deferred<CheckAnswer>) =>
    publish.pipe(Effect.andThen(forkGuarded(runCheck(answer), undefined, failed(answer))));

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
   * hand from `ready`, or answers from what is under way. Returns where the
   * answer arrives.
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
        case "restarting":
          return [
            { kind: "known", answer: { kind: progress.status, version: progress.version } },
            current,
          ];
      }
      return progress satisfies never;
    });
    switch (start.kind) {
      case "check":
        yield* startCheck(answer);
        return answer;
      case "recheck":
        yield* publish;
        yield* forkGuarded(recheck(start.inHand, answer), start.inHand, failed(answer));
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
      inHand,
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
