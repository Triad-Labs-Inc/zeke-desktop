import { desktopLinkScheme } from "@zeke/shared";
import { app, BrowserWindow, ipcMain, utilityProcess } from "electron";
import { Effect } from "effect";
import path from "node:path";
import { IpcChannel } from "../ipc.ts";
import { makeAccountStore } from "./accounts/AccountStore.ts";
import { makeAccounts } from "./accounts/accounts.ts";
import { registerAccountsIpc } from "./accounts/accountsIpc.ts";
import { makeDesktopAuthClient } from "./accounts/desktopAuthClient.ts";
import { electronAccountStoreIo } from "./accounts/electronAccountStoreIo.ts";
import { registerSignInLinks } from "./accounts/registerSignInLinks.ts";
import { makeServerAuth } from "./accounts/serverAuth.ts";
import { makeHealthReport } from "./healthReport.ts";
import { serverUrlConfig } from "./serverUrl.ts";

const APP_ID = "so.zeke.desktop";

const createWindow = Effect.sync(() => {
  const mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    title: "Zeke",
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The window shows only our own page: no pop-ups, no navigating away.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());

  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  if (!app.isPackaged && devServerUrl !== undefined) {
    void mainWindow.loadURL(devServerUrl);
  } else {
    void mainWindow.loadFile(path.join(import.meta.dirname, "../renderer/index.html"));
  }
});

/** Starts the runner, the utility process that will run agent tasks. */
const startRunner = Effect.sync(() =>
  utilityProcess.fork(path.join(import.meta.dirname, "runner.js"), [], {
    serviceName: "Zeke runner",
  }),
);

/** Tell every window that the account list changed. */
const notifyAccountsChanged = () => {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(IpcChannel.accountsChanged);
  }
};

const main = Effect.gen(function* () {
  app.setAppUserModelId(APP_ID);

  // First-days check: desktop sign-in (checks 9 and 10). A development run
  // uses its own link scheme, so it never takes sign-in links away from an
  // installed copy of the app.
  const build = app.isPackaged ? "installed" : "development";
  const serverUrl = yield* serverUrlConfig;
  const accounts = makeAccounts({
    store: yield* makeAccountStore(
      electronAccountStoreIo(path.join(app.getPath("userData"), "accounts.json")),
    ),
    serverAuth: makeServerAuth(serverUrl),
    signInClient: makeDesktopAuthClient(serverUrl, build),
    onAccountsChanged: notifyAccountsChanged,
  });

  // Electron calls the handlers below outside this Effect; they run with its services.
  const context = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);

  // Registered before the app is ready: macOS may deliver the return link
  // while the app is still starting.
  const isOnlyCopy = registerSignInLinks(desktopLinkScheme[build], (code) => {
    void runPromise(
      accounts
        .completeSignIn(code)
        .pipe(
          Effect.catch((error) => Effect.logError("Sign-in from the return link failed", error)),
        ),
    );
  });
  if (!isOnlyCopy) {
    // Another copy already runs; it receives the link through `second-instance`.
    app.quit();
    return;
  }

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  yield* Effect.promise(() => app.whenReady());

  ipcMain.handle(IpcChannel.getHealthReport, () => runPromise(makeHealthReport));
  registerAccountsIpc(accounts, runPromise);

  yield* startRunner;
  yield* createWindow;

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      runSync(createWindow);
    }
  });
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
