import { type DesktopBuild, desktopLinkScheme } from "@zeke/shared";
import { app, BrowserWindow, ipcMain, utilityProcess } from "electron";
import { Effect, Layer } from "effect";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { IpcChannel } from "../ipc.ts";
import { Accounts, defaultPendingSignInLifetime } from "./accounts/Accounts.ts";
import { isAppSender, makeAccountsIpcHandlers } from "./accounts/accountsIpc.ts";
import { AccountStore } from "./accounts/AccountStore.ts";
import {
  electronAccountFile,
  electronAccountsListener,
  electronSystemBrowser,
  electronTokenCipher,
} from "./accounts/electronServices.ts";
import { serverAddressFor } from "./accounts/serverAddress.ts";
import { ServerApi } from "./accounts/ServerApi.ts";
import { claimSignInLinks, type SignInLinks } from "./accounts/signInLinks.ts";
import { makeHealthReport } from "./healthReport.ts";

const APP_ID = "so.zeke.desktop";

const rendererFile = path.join(import.meta.dirname, "../renderer/index.html");

/** The page the window loads: the dev server in development, else the packaged file. */
const appPageUrl = () => {
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  return !app.isPackaged && devServerUrl !== undefined
    ? devServerUrl
    : pathToFileURL(rendererFile).href;
};

const createWindow = Effect.sync(() => {
  const mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    title: "Zeke",
    // Hidden until the page has painted, so the empty white window never flashes.
    show: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());

  // The window shows only our own page: no pop-ups, no navigating away.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());

  void mainWindow.loadURL(appPageUrl());
});

/** Starts the runner, the utility process that will run agent tasks. */
const startRunner = Effect.sync(() =>
  utilityProcess.fork(path.join(import.meta.dirname, "runner.js"), [], {
    serviceName: "Zeke runner",
  }),
);

/** Sign-in and accounts, over Electron, the file system and the server. */
const accountsLayer = (build: DesktopBuild) => {
  const serverAddress = serverAddressFor(build);
  return Accounts.layer({
    build,
    serverAddress,
    pendingSignInLifetime: defaultPendingSignInLifetime,
  }).pipe(
    Layer.provide([
      AccountStore.layer.pipe(
        Layer.provide([
          electronTokenCipher,
          electronAccountFile(path.join(app.getPath("userData"), "accounts.json")),
        ]),
      ),
      ServerApi.layer({ serverAddress, scheme: desktopLinkScheme[build], fetch: globalThis.fetch }),
      electronSystemBrowser,
      electronAccountsListener,
    ]),
  );
};

/** Everything that runs once the app is ready, with `Accounts` available. */
const runApp = (signInLinks: SignInLinks) =>
  Effect.gen(function* () {
    // Electron calls the handlers below outside this Effect; they run with its services.
    const context = yield* Effect.context<Accounts>();
    const runPromise = Effect.runPromiseWith(context);
    const runSync = Effect.runSyncWith(context);
    const runFork = Effect.runForkWith(context);

    ipcMain.handle(IpcChannel.getHealthReport, () => runPromise(makeHealthReport));
    const accountsHandlers = yield* makeAccountsIpcHandlers;
    for (const [channel, handler] of Object.entries(accountsHandlers)) {
      ipcMain.handle(channel, (event, input: unknown) => {
        // Account actions only for our own page in our own window's main
        // frame; see `isAppSender`.
        const frame = event.senderFrame;
        const sender = {
          isAppWindowMainFrame:
            frame !== null &&
            BrowserWindow.fromWebContents(event.sender) !== null &&
            frame.processId === event.sender.mainFrame.processId &&
            frame.routingId === event.sender.mainFrame.routingId,
          frameUrl: frame?.url,
        };
        if (!isAppSender(sender, appPageUrl())) {
          return Promise.reject(new Error("Account calls are answered only for the app's window."));
        }
        return runPromise(handler(input));
      });
    }

    const accounts = yield* Accounts;
    signInLinks.deliverTo((code) => runFork(accounts.completeSignIn(code)));

    yield* startRunner;
    yield* createWindow;

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        runSync(createWindow);
      }
    });

    // Keep the services, and the fibers they started, alive until the app quits.
    return yield* Effect.never;
  });

const main = Effect.gen(function* () {
  app.setAppUserModelId(APP_ID);

  // A development run has its own link scheme, so it never takes sign-in
  // links away from an installed copy of the app on the same computer.
  const build: DesktopBuild = app.isPackaged ? "installed" : "development";

  // Before the app is ready: macOS may deliver the sign-in link while the
  // app is still starting.
  const signInLinks = claimSignInLinks(desktopLinkScheme[build]);
  if (!signInLinks.isOnlyCopy) {
    // Another copy runs; it receives the link through `second-instance`.
    return yield* Effect.sync(() => app.quit());
  }

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  yield* Effect.promise(() => app.whenReady());

  return yield* runApp(signInLinks).pipe(Effect.provide(accountsLayer(build)));
});

Effect.runFork(
  main.pipe(
    Effect.catchCause((cause) =>
      Effect.logFatal("Zeke Desktop failed to start", cause).pipe(
        Effect.andThen(Effect.sync(() => app.exit(1))),
      ),
    ),
  ),
);
