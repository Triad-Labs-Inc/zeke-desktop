import type { DesktopBuild } from "@zeke/shared";
import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { app, dialog, type MessageBoxOptions } from "electron";
import { Context, Effect, Layer } from "effect";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { IpcChannel } from "../../ipc.ts";
import { installedAppName } from "../appIdentity.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { readArchive } from "./updateArchive.ts";
import { isFeedRequest, readAnnouncement, updatesItself } from "./updateRules.ts";
import {
  type CheckAnswer,
  Updater,
  UpdaterFailed,
  UpdatePrompt,
  Updates,
  UpdatesListener,
} from "./Updates.ts";
import { encodeUpdatesView, makeUpdatesIpcHandlers } from "./updatesIpc.ts";

/**
 * The Electron side of updating: electron-updater, the native message
 * boxes and the window. The only file that imports `electron-updater`, and
 * only when an installed release on macOS starts updating; tests provide
 * their own `Updater`, listener and prompt instead.
 */

/**
 * electron-updater sends this header, holding a random id it keeps per
 * install in `<userData>/.updaterId`, for staged rollouts. Zeke stages
 * nothing, so every install sends the same value and the id never leaves
 * the computer.
 */
const anonymousStagingHeader = { "x-user-staging-id": "00000000-0000-0000-0000-000000000000" };

/**
 * Runs one of electron-updater's calls; any failure is an `UpdaterFailed`.
 * `call` gets a signal that aborts when the effect is interrupted.
 */
const attempt = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: () => new UpdaterFailed() });

/**
 * electron-updater's Mac updater, set up so that it never decides alone:
 * it downloads only when asked, installs only when asked, never goes back
 * to an older version, and logs nothing (its log lines carry addresses).
 * It reads the feed address from `Resources/app-update.yml`, which the
 * packager writes from `macUpdateFeedUrl` for a release. It answers only
 * when the app is packaged.
 */
const electronUpdater = Layer.effect(
  Updater,
  Effect.gen(function* () {
    const { CancellationToken, MacUpdater } = yield* Effect.promise(
      () => import("electron-updater"),
    );
    const updater = new MacUpdater();
    updater.logger = null;
    updater.autoDownload = false;
    // Squirrel.Mac gets the archive only at `quitAndInstall`.
    updater.autoInstallOnAppQuit = false;
    // Never set `channel`: that turns `allowDowngrade` on.
    updater.allowDowngrade = false;
    // The feed's server answers one range per request, and no blockmaps are published.
    updater.disableDifferentialDownload = true;
    updater.requestHeaders = anonymousStagingHeader;
    updater.isUserWithinRollout = () => true;
    // A failure electron-updater reports after its caller stopped waiting
    // (Squirrel.Mac's, however late) must never be an unhandled `error`
    // event, which would throw in the main process. electron-updater adds
    // such a listener of its own today; this one does not depend on it.
    updater.on("error", () => {});

    // Every request electron-updater makes goes through this session, a
    // redirect's too: it follows one itself, as a new request. Anything
    // outside the feed's folder is cancelled, so it fails instead of
    // leaving. Squirrel.Mac fetches the archive from electron-updater's
    // local server with its own HTTP client, outside this session.
    const session = updater.netSession;
    session.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isFeedRequest(details.url, macUpdateFeedUrl) });
    });

    return Updater.of({
      runningVersion: app.getVersion(),
      // electron-updater hands every caller the check under way until it
      // settles, and its requests never time out, so a check that is
      // interrupted ends the session's connections: the stuck request
      // fails, and the next check starts afresh.
      check: attempt((signal) => {
        signal.addEventListener("abort", () => void session.closeAllConnections().catch(() => {}));
        return updater.checkForUpdates();
      }).pipe(
        Effect.flatMap((result) => {
          if (result === null || !result.isUpdateAvailable) {
            return Effect.undefined;
          }
          const announcement = readAnnouncement(result.updateInfo);
          return announcement === undefined
            ? Effect.fail(new UpdaterFailed())
            : Effect.succeed(announcement);
        }),
      ),
      // `MacUpdater` hands Squirrel.Mac the same file it answers here (the
      // `downloadedFile` of its `update-downloaded` event). A later check
      // that finds the same version does not change that file.
      download: attempt((signal) => {
        const cancellation = new CancellationToken();
        signal.addEventListener("abort", () => cancellation.cancel());
        return updater.downloadUpdate(cancellation);
      }).pipe(
        Effect.flatMap(([file]) =>
          file === undefined ? Effect.fail(new UpdaterFailed()) : Effect.succeed(file),
        ),
      ),
      readArchive: (file) => readArchive(file, installedAppName),
      discard: (file) => attempt(() => rm(file, { force: true })).pipe(Effect.ignore),
      // Squirrel.Mac's refusal (a signature that does not satisfy the
      // running app's requirement, or a lower version) arrives as the
      // updater's `error`.
      install: Effect.callback<never, UpdaterFailed>((resume) => {
        const failed = () => resume(Effect.fail(new UpdaterFailed()));
        updater.once("error", failed);
        try {
          updater.quitAndInstall();
        } catch {
          failed();
        }
        return Effect.sync(() => updater.off("error", failed));
      }),
    });
  }),
);

/** Sends every new updates view to the app's windows. */
const electronUpdatesListener = (appPageUrl: string) =>
  Layer.succeed(
    UpdatesListener,
    UpdatesListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.updatesChanged, encodeUpdatesView(view)),
    }),
  );

/** The message box for each answer to a check from the menu. Plain words. */
const messageBoxFor = (answer: CheckAnswer): MessageBoxOptions => {
  if (answer.kind === "up-to-date") {
    return {
      type: "info",
      message: "You're up to date",
      detail: `Zeke ${answer.runningVersion} is the newest version.`,
    };
  }
  if (answer.kind === "downloading") {
    return {
      type: "info",
      message: "A new version is on its way",
      detail: `Zeke ${answer.version} is being downloaded. Once it is ready, you can restart to update.`,
    };
  }
  if (answer.kind === "ready") {
    return {
      type: "info",
      message: "A new version is ready",
      detail: `Zeke ${answer.version} is ready to install. Text you have typed but not sent will be lost when Zeke restarts.`,
      buttons: ["Restart to update", "Later"],
      defaultId: 0,
      cancelId: 1,
    };
  }
  return {
    type: "warning",
    message: "Zeke could not check for updates.",
    detail: "Check your connection and try again.",
  };
};

/** Answers a check from the menu with a native message box. */
const electronUpdatePrompt = Layer.succeed(
  UpdatePrompt,
  UpdatePrompt.of({
    answerCheck: (answer) =>
      Effect.promise(() => dialog.showMessageBox(messageBoxFor(answer))).pipe(
        Effect.map(({ response }) => answer.kind === "ready" && response === 0),
      ),
  }),
);

/**
 * Updating for this run: the working one for an installed release on
 * macOS (`updatesItself`), and the inert one for every other run, which
 * constructs nothing from electron-updater and asks nobody. An updater
 * that cannot even be set up leaves the app running without updates,
 * never stops it.
 */
const updatesLayer = (build: DesktopBuild, appPageUrl: string) => {
  const inert = Updates.inert(app.getVersion());
  const working = updatesItself({
    build,
    platform: process.platform,
    hasUpdateAddress: existsSync(path.join(process.resourcesPath, "app-update.yml")),
  });
  return working
    ? Updates.layer.pipe(
        Layer.provide([electronUpdater, electronUpdatesListener(appPageUrl), electronUpdatePrompt]),
        Layer.catchCause(() =>
          Layer.unwrap(Effect.logWarning("Zeke could not set up updating.").pipe(Effect.as(inert))),
        ),
      )
    : inert;
};

/**
 * Starts updating, apart from the other services, so that neither waits
 * for the other: the accounts can wait for a Keychain prompt. It lives as
 * long as the scope it is started in. Returns the window's handlers and
 * what the menu's Check for Updates… runs.
 */
export const startUpdates = (build: DesktopBuild, appPageUrl: string) =>
  Effect.gen(function* () {
    const updates = Context.get(yield* Layer.build(updatesLayer(build, appPageUrl)), Updates);
    return {
      handlers: yield* makeUpdatesIpcHandlers.pipe(Effect.provideService(Updates, updates)),
      checkFromMenu: () => {
        Effect.runFork(updates.checkFromMenu);
      },
    };
  });
