import { app, BrowserWindow, dialog, utilityProcess } from "electron";
import { Layer } from "effect";
import { StudioIpcChannel } from "../../studioIpc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import type { RunnerProcessFactory } from "./RunnerSupervisor.ts";
import type { ShutdownIntent } from "./ShutdownCoordinator.ts";
import { StudioListener } from "./Studio.ts";
import type { ExtractionWorkerFactory } from "./studioArtifactIndexer.ts";

/**
 * Electron-specific adapters for Studio's supervised runner utility process,
 * window push listener, and active-run quit/update dialog.
 */

export const electronStudioListener = (appPage: string) =>
  Layer.succeed(StudioListener, {
    changed: (event) => sendToAppWindows(appPage, StudioIpcChannel.studioChanged, event),
    invalidated: (event) => sendToAppWindows(appPage, StudioIpcChannel.studioInvalidated, event),
  });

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
    }
    const child = utilityProcess.fork(runnerScriptPath, [], {
      serviceName: "Zeke runner",
      env,
    });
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

export const makeElectronIndexWorkerFactory =
  (workerScriptPath: string): ExtractionWorkerFactory =>
  () => {
    const child = utilityProcess.fork(workerScriptPath, [], {
      serviceName: "Zeke Studio indexer",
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
