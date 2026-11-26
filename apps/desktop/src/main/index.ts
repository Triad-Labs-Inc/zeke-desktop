import { app, BrowserWindow, ipcMain, utilityProcess } from "electron";
import { Effect } from "effect";
import path from "node:path";
import { IpcChannel } from "../ipc.ts";
import { makeHealthReport } from "./healthReport.ts";

const APP_ID = "so.zeke.desktop";

/** Links such as `zeke-desktop://...` open this app. Sign-in will use it. */
const PROTOCOL_SCHEME = "zeke-desktop";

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

const main = Effect.gen(function* () {
  app.setAppUserModelId(APP_ID);
  // In development the executable is Electron itself, so only an installed
  // app claims the scheme.
  if (app.isPackaged) {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
  }

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  yield* Effect.promise(() => app.whenReady());

  // Electron calls the handlers below outside this Effect; they run with its services.
  const context = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);

  ipcMain.handle(IpcChannel.getHealthReport, () => runPromise(makeHealthReport));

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
