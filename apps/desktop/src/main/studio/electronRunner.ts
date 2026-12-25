import { app, BrowserWindow, dialog, utilityProcess } from "electron";
import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { StudioMachineLoadListener } from "./StudioMachineLoad.ts";
import type { RunnerProcessFactory } from "./RunnerSupervisor.ts";
import type { ShutdownIntent } from "./ShutdownCoordinator.ts";
import { StudioListener } from "./Studio.ts";
import type { ExtractionWorkerFactory } from "./studioLibraryIndexer.ts";
import type { SheetsWorkerFactory } from "./studioSheetsEngine.ts";

/**
 * Electron-specific adapters for Studio's supervised runner utility process
 * and native active-run quit/update confirmation dialog.
 */

export const makeElectronRunnerFactory =
  (runnerScriptPath: string): RunnerProcessFactory =>
  () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ZEKE_MAIN_PID: String(process.pid),
    };
    // Never allow the test-only FakeAdapter flag inside packaged production builds.
    if (app.isPackaged) {
      delete env.ZEKE_STUDIO_ENABLE_FAKE_ADAPTER;
      env.ZEKE_APP_IS_PACKAGED = "1";
    } else {
      env.ZEKE_APP_IS_PACKAGED = "0";
    }
    const child = utilityProcess.fork(runnerScriptPath, [], {
      serviceName: "Zeke runner",
      env,
    });
    // Prevent uncaught ERR_UNHANDLED_ERROR on child V8 FatalError; Electron still emits "exit".
    child.on("error", () => undefined);
    return {
      send: (message) => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
        child.postMessage(message);
      },
      onMessage: (handler) => {
        child.on("message", handler);
        return () => child.off("message", handler);
      },
      onExit: (handler) => {
        child.on("exit", handler);
        return () => child.off("exit", handler);
      },
      kill: () => {
        child.kill();
      },
    };
  };

/** Spawns Studio's bounded text extraction worker inside an Electron utility process (asar-safe). */
export const makeElectronIndexWorkerFactory =
  (workerScriptPath: string): ExtractionWorkerFactory =>
  () => {
    const child = utilityProcess.fork(workerScriptPath, [], {
      serviceName: "Zeke Studio indexer",
    });
    child.on("error", () => undefined);
    return {
      send: (message) => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
        child.postMessage(message);
      },
      onMessage: (handler) => {
        child.on("message", handler);
        return () => child.off("message", handler);
      },
      onExit: (handler) => {
        child.on("exit", handler);
        return () => child.off("exit", handler);
      },
      terminate: () => {
        child.kill();
      },
    };
  };

/** Spawns Studio's isolated IronCalc WASM worker inside an Electron utility process (asar-safe). */
export const makeElectronSheetsWorkerFactory =
  (workerScriptPath: string): SheetsWorkerFactory =>
  () => {
    const child = utilityProcess.fork(workerScriptPath, [], {
      serviceName: "Zeke Studio sheets engine",
    });
    child.on("error", () => undefined);
    return {
      send: (message) => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
        child.postMessage(message);
      },
      onMessage: (handler) => {
        child.on("message", handler);
        return () => child.off("message", handler);
      },
      onExit: (handler) => {
        child.on("exit", handler);
        return () => child.off("exit", handler);
      },
      terminate: () => {
        child.kill();
      },
    };
  };

export const confirmActiveStudioRuns = async (
  count: number,
  intent: ShutdownIntent,
): Promise<boolean> => {
  const verb = intent === "update" ? "Restart and update" : "Quit Zeke";
  const noun = count === 1 ? "1 agent task is" : `${count} agent tasks are`;
  const detail =
    intent === "update"
      ? `${noun} still running in Studio. Installing the update now will interrupt them; you can retry or continue afterward.`
      : `${noun} still running in Studio. Quitting now will interrupt them; you can retry or continue when you reopen Zeke.`;

  const focused = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const dialogOptions = {
    type: "warning" as const,
    buttons: ["Keep running", verb],
    defaultId: 0,
    cancelId: 0,
    title:
      intent === "update" ? "Update while tasks are running?" : "Quit while tasks are running?",
    message: `${noun} still running`,
    detail,
  };
  const result =
    focused !== undefined
      ? await dialog.showMessageBox(focused, dialogOptions)
      : await dialog.showMessageBox(dialogOptions);
  return result.response === 1;
};

/** Broadcasts revisioned Studio push updates and invalidations to app windows. */
export const electronStudioListener = (appPageUrl: string) =>
  Layer.succeed(
    StudioListener,
    StudioListener.of({
      changed: (event) => sendToAppWindows(appPageUrl, IpcChannel.studioChanged, event),
      invalidated: (event) => sendToAppWindows(appPageUrl, IpcChannel.studioInvalidated, event),
    }),
  );

/** Tells app windows when the low memory or disk warning changes. */
export const electronStudioMachineLoadListener = (appPageUrl: string) =>
  Layer.succeed(
    StudioMachineLoadListener,
    StudioMachineLoadListener.of({
      changed: (warning) =>
        sendToAppWindows(appPageUrl, IpcChannel.studioMachineWarningChanged, warning),
    }),
  );
