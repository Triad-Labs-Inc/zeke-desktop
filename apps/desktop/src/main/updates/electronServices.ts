import type { DesktopBuild } from "@zeke/shared";
import { app, dialog, type MessageBoxOptions } from "electron";
import { Context, Effect, Layer } from "effect";
import { rm } from "node:fs/promises";
import { IpcChannel } from "../../ipc.ts";
import { installedAppName } from "../appIdentity.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { readArchive } from "./updateArchive.ts";
import { readAnnouncement } from "./updateRules.ts";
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
 * only when an installed build on macOS starts updating; tests provide
 * their own `Updater`, listener and prompt instead.
 */

/**
 * electron-updater sends this header, holding a random id it keeps per
 * install in `<userData>/.updaterId`, for staged rollouts. Zeke stages
 * nothing, so every install sends the same value and the id never leaves
 * the computer.
 */
const anonymousStagingHeader = { "x-user-staging-id": "00000000-0000-0000-0000-000000000000" };

/** Runs one of electron-updater's calls; any failure is an `UpdaterFailed`. */
const attempt = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: () => new UpdaterFailed() });

/**
 * electron-updater's Mac updater, set up so that it never decides alone:
 * it downloads only when asked, installs only when asked, never goes back
 * to an older version, and logs nothing (its log lines carry addresses).
 * It reads the feed address from `Resources/app-update.yml`, which the
 * packager writes from `macUpdateFeedUrl`. It answers only when the app is
 * packaged.
 */
const electronUpdater = Layer.effect(
  Updater,
  Effect.gen(function* () {
    const { MacUpdater } = yield* Effect.promise(() => import("electron-updater"));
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

    return Updater.of({
      runningVersion: app.getVersion(),
      check: attempt(() => updater.checkForUpdates()).pipe(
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
      // `downloadedFile` of its `update-downloaded` event).
      download: attempt(() => updater.downloadUpdate()).pipe(
        Effect.flatMap(([file]) =>
          file === undefined ? Effect.fail(new UpdaterFailed()) : Effect.succeed(file),
        ),
      ),
      readArchive: (file) => readArchive(file, installedAppName),
      discard: (file) => attempt(() => rm(file, { force: true })).pipe(Effect.ignore),
      // Squirrel.Mac's refusal (a signature that does not satisfy the
      // running app's requirement) arrives as the updater's `error`.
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
 * Updating for this run: the working one for an installed build on macOS,
 * which every installed Mac app has, and the inert one for every other
 * run, which constructs nothing from electron-updater and asks nobody. An
 * updater that cannot even be set up leaves the app running without
 * updates, never stops it.
 */
const updatesLayer = (build: DesktopBuild, appPageUrl: string) => {
  const inert = Updates.inert(app.getVersion());
  return build === "installed" && process.platform === "darwin"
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
