import { type DesktopBuild, desktopLinkScheme } from "@zeke/shared";
import { app, BrowserWindow, ipcMain, utilityProcess } from "electron";
import { Effect, Layer } from "effect";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { accountsChannels, IpcChannel } from "../ipc.ts";
import { Accounts, defaultPendingSignInLifetime } from "./accounts/Accounts.ts";
import {
  type AccountsIpcHandlers,
  isAppSender,
  makeAccountsIpcHandlers,
} from "./accounts/accountsIpc.ts";
import { AccountStore } from "./accounts/AccountStore.ts";
import {
  electronAccountFile,
  electronAccountsListener,
  electronSystemBrowser,
  electronTokenCipher,
  ipcSenderOf,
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
      electronAccountsListener(appPageUrl()),
    ]),
  );
};

/** Everything that runs once the app is ready. */
const runApp = (build: DesktopBuild, signInLinks: SignInLinks) =>
  Effect.gen(function* () {
    // The window comes first: building the accounts decrypts the saved
    // tokens, which on macOS can wait for a Keychain prompt. Until they are
    // ready, the window's account calls wait (it shows no accounts yet).
    const accountsHandlers = Promise.withResolvers<AccountsIpcHandlers>();

    ipcMain.handle(IpcChannel.getHealthReport, () => Effect.runPromise(makeHealthReport));
    for (const channel of accountsChannels) {
      ipcMain.handle(channel, async (event, input: unknown) => {
        // Account actions only for our own page in our own window's main
        // frame; see `isAppSender`.
        if (!isAppSender(ipcSenderOf(event), appPageUrl())) {
          throw new Error("Account calls are answered only for the app's window.");
        }
        const handlers = await accountsHandlers.promise;
        return Effect.runPromise(handlers[channel](input));
      });
    }

    yield* startRunner;
    yield* createWindow;

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        Effect.runSync(createWindow);
      }
    });

    return yield* Effect.gen(function* () {
      accountsHandlers.resolve(yield* makeAccountsIpcHandlers);
      // Electron calls this outside this Effect; it runs with its services.
      const runFork = Effect.runForkWith(yield* Effect.context<Accounts>());
      const accounts = yield* Accounts;
      // Codes that arrived earlier wait in `signInLinks` until now.
      signInLinks.deliverTo((code) => runFork(accounts.completeSignIn(code)));

      // Keep the services, and the fibers they started, alive until the app quits.
      return yield* Effect.never;
    }).pipe(Effect.provide(accountsLayer(build)));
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

  return yield* runApp(build, signInLinks);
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
