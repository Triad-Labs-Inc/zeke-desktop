import type { DesktopBuild } from "@zeke/shared";
import { macFileUrlOf, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import { app, dialog, type MessageBoxOptions } from "electron";
import { Context, Effect, Layer } from "effect";
import type { ProgressInfo } from "electron-updater";
import { existsSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { IpcChannel } from "../../ipc.ts";
import { installedAppName } from "../appIdentity.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { measureArchive, readArchive } from "./updateArchive.ts";
import { type DownloadedArchive, Updater, UpdaterFailed } from "./updater.ts";
import {
  type Announcement,
  isFeedRequest,
  readAnnouncement,
  responseLimit,
  startableChips,
  updatesItself,
  withdrawalOf,
} from "./updateRules.ts";
import { type CheckAnswer, UpdatePrompt, Updates, UpdatesListener } from "./Updates.ts";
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
 * The headers of the request for a withdrawal marker: the very ones
 * electron-updater sends with each of its requests (its own `User-Agent`
 * and `Cache-Control`, set by `configureRequestOptions` in
 * builder-util-runtime's `httpExecutor.js`, and the staging header), so
 * this request tells the server nothing the others do not.
 */
const withdrawalRequestHeaders = {
  ...anonymousStagingHeader,
  "User-Agent": "electron-builder",
  "Cache-Control": "no-cache",
};

/**
 * The download under way: what it fetches and, once its archive's response
 * was let through, the most it may receive (0 before). Only one runs at a
 * time, and no other request of the session runs beside it.
 */
interface DownloadUnderWay {
  readonly announcement: Announcement;
  readonly limit: number;
}

/**
 * Runs one of electron-updater's calls; any failure is an `UpdaterFailed`.
 * `call` gets a signal that aborts when the effect is interrupted.
 */
const attempt = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: () => new UpdaterFailed() });

/**
 * Whether electron-updater failed because the feed file is not there. Its
 * generic provider turns the feed's HTTP 404 into this code (the status
 * itself is not kept): a feed that is gone announces nothing.
 */
const isMissingFeed = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";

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
    // but the feed, an update archive or a withdrawal marker is cancelled,
    // so it fails instead of leaving. Squirrel.Mac fetches the archive from
    // electron-updater's local server with its own HTTP client, outside
    // this session.
    const session = updater.netSession;
    session.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isFeedRequest(details.url) });
    });

    // Every response is judged by what was requested (rule 2,
    // `responseLimit`): the feed's and a marker's by the catalogue's
    // ceiling for their kind, and an archive's, only while it downloads, by
    // its announced size, which the `download-progress` watch below then
    // holds it to. Anything else is cancelled.
    let downloadUnderWay: DownloadUnderWay | undefined;
    session.webRequest.onHeadersReceived((details, callback) => {
      const limit = responseLimit(
        {
          url: details.url,
          method: details.method,
          statusCode: details.statusCode,
          headers: details.responseHeaders ?? {},
        },
        downloadUnderWay?.announcement,
      );
      if (limit !== undefined && downloadUnderWay !== undefined) {
        downloadUnderWay = { ...downloadUnderWay, limit };
      }
      callback({ cancel: limit === undefined });
    });

    /** Ends every connection of the session: a request on one fails at once. */
    const closeConnections = () => session.closeAllConnections().catch(() => {});

    return Updater.of({
      runningVersion: app.getVersion(),
      startableChips: startableChips(process.arch, app.runningUnderARM64Translation),
      // electron-updater hands every caller the check under way until it
      // settles, and its requests never time out, so a check that is
      // interrupted ends the session's connections: the stuck request
      // fails, and the next check starts afresh.
      check: attempt((signal) => {
        signal.addEventListener("abort", () => void closeConnections());
        return updater
          .checkForUpdates()
          .catch((error: unknown) => (isMissingFeed(error) ? null : Promise.reject(error)));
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
      // A `HEAD` request through electron-updater's own session, so the
      // filter and the response gate above apply to it too. It sends no
      // cookie, follows no redirect (a redirect fails it, which counts as
      // unknown), and stores nothing: the partition has no cache, and
      // `no-store` asks for none.
      withdrawal: (version) =>
        Effect.tryPromise({
          try: (signal) =>
            session.fetch(macFileUrlOf(macReleaseFiles.withdrawnMarker(version)), {
              method: "HEAD",
              headers: withdrawalRequestHeaders,
              credentials: "omit",
              redirect: "error",
              cache: "no-store",
              signal,
            }),
          catch: () => new UpdaterFailed(),
        }).pipe(
          Effect.map((response) => withdrawalOf(response.status)),
          Effect.orElseSucceed(() => "unknown" as const),
        ),
      // `MacUpdater` hands Squirrel.Mac the same file it answers here (the
      // `downloadedFile` of its `update-downloaded` event). A later check
      // that finds the same version does not change that file.
      //
      // Under Electron, cancelling electron-updater's token only rejects
      // its promise: its HTTP executor never aborts the request
      // (`doDownload` in builder-util-runtime's `httpExecutor.js` ignores
      // `onCancel`), which would keep writing. So stopping also ends the
      // session's connections. Interruption then waits for electron-updater
      // to let go of the download (it clears its `downloadPromise` when the
      // promise settles, which the cancellation makes prompt), so no new
      // download starts beside the old one; an archive that finished anyway
      // is deleted. On failure, electron-updater empties its pending folder,
      // the partial file with it.
      download: (announcement) =>
        Effect.callback<DownloadedArchive, UpdaterFailed>((resume) => {
          const cancellation = new CancellationToken();
          const stop = () => {
            cancellation.cancel();
            return closeConnections();
          };
          // electron-updater reports progress only while someone listens,
          // at most once a second, and only for a response that declared its
          // length (`configurePipes` in `httpExecutor.js`), which
          // `onHeadersReceived` above requires of an archive. `transferred`
          // counts the bytes received; more than the size announced for the
          // archive let through stops the download (before any is, the limit
          // is 0). Should it finish all the same, it still faces the SHA-512
          // check and rule 3's size check.
          const watchSize = ({ transferred }: ProgressInfo) => {
            if (transferred > (downloadUnderWay?.limit ?? 0)) {
              void stop();
            }
          };
          downloadUnderWay = { announcement, limit: 0 };
          updater.on("download-progress", watchSize);
          const download = (async () => {
            const [file] = await updater.downloadUpdate(cancellation);
            if (file === undefined) {
              throw new Error("electron-updater named no downloaded file.");
            }
            return { file, size: (await stat(file)).size };
          })().finally(() => {
            downloadUnderWay = undefined;
            updater.off("download-progress", watchSize);
          });
          download.then(
            (downloaded) => resume(Effect.succeed(downloaded)),
            () => resume(Effect.fail(new UpdaterFailed())),
          );
          return Effect.promise(async () => {
            await stop();
            // The download may have finished as it was stopped (electron-updater
            // no longer checks the token once the file has its name): nobody
            // holds that archive now, so it goes.
            const finished = await download.catch(() => undefined);
            if (finished !== undefined) {
              await rm(finished.file, { force: true }).catch(() => {});
            }
          });
        }),
      readArchive: (file) => readArchive(file, installedAppName),
      measureArchive,
      discard: (file) =>
        attempt(() => rm(file, { force: true })).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      // Squirrel.Mac's refusal (a signature that does not satisfy the
      // running app's requirement, or a lower version) arrives as the
      // updater's `error`. Once Squirrel.Mac has staged an update, neither
      // `MacUpdater` (`squirrelDownloadedUpdate`) nor Electron's native
      // updater forgets it this run, so a second call would install that
      // update whatever was downloaded since: `Updates.ts` calls this once.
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
  switch (answer.kind) {
    case "up-to-date":
      return {
        type: "info",
        message: "You're up to date",
        detail: `Zeke ${answer.runningVersion} is the newest version.`,
      };
    case "downloading":
      return {
        type: "info",
        message: "A new version is on its way",
        detail: `Zeke ${answer.version} is being downloaded. Once it is ready, you can restart to update.`,
      };
    case "ready":
      return {
        type: "info",
        message: "A new version is ready",
        detail: `Zeke ${answer.version} is ready to install. Text you have typed but not sent will be lost when Zeke restarts.`,
        buttons: ["Restart to update", "Later"],
        defaultId: 0,
        cancelId: 1,
      };
    case "restarting":
      return {
        type: "info",
        message: "Zeke is restarting to update",
        detail: `Zeke ${answer.version} will open once it is installed.`,
      };
    case "failed":
      return {
        type: "warning",
        message: "Zeke could not check for updates.",
        detail: "Check your connection and try again.",
      };
    case "stopped":
      return {
        type: "warning",
        message: "Zeke could not install the update.",
        detail: "Quit Zeke and open it again to try once more.",
      };
  }
  // A new kind of answer fails to compile here until it has a box above.
  return answer satisfies never;
};

/** Answers the menu with native message boxes. */
const electronUpdatePrompt = Layer.succeed(
  UpdatePrompt,
  UpdatePrompt.of({
    answerCheck: (answer) =>
      Effect.promise(() => dialog.showMessageBox(messageBoxFor(answer))).pipe(
        Effect.map(({ response }) => answer.kind === "ready" && response === 0),
      ),
    tellNotRestarted: (notice) =>
      Effect.promise(() =>
        dialog.showMessageBox({ type: "info", message: "Zeke did not restart", detail: notice }),
      ).pipe(Effect.asVoid),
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
 * long as the scope it is started in. Returns the window's handlers and,
 * only for a run that updates itself, what the menu's Check for Updates…
 * runs: the menu offers nothing that would do nothing.
 */
export const startUpdates = (build: DesktopBuild, appPageUrl: string) =>
  Effect.gen(function* () {
    const updates = Context.get(yield* Layer.build(updatesLayer(build, appPageUrl)), Updates);
    const selfUpdating = (yield* updates.view).status !== "unavailable";
    return {
      handlers: yield* makeUpdatesIpcHandlers.pipe(Effect.provideService(Updates, updates)),
      checkFromMenu: selfUpdating
        ? () => {
            Effect.runFork(updates.checkFromMenu);
          }
        : undefined,
    };
  });
