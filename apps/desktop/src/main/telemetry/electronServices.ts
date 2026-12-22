import { app } from "electron";
import { Context, Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { nodeTextFile } from "../workspaces/SelectionFile.ts";
import { makePostHogTransport } from "./postHogTransport.ts";
import {
  Telemetry,
  TelemetryFile,
  TelemetryListener,
  type TelemetrySetup,
  TelemetryTransport,
} from "./Telemetry.ts";
import { encodeTelemetryView, makeTelemetryIpcHandlers } from "./telemetryIpc.ts";

/**
 * The Electron side of diagnostics: the file, the window and `fetch`.
 * Tests provide their own file, listener and transport instead.
 */

/** Sends every new view to the app's windows. */
const electronTelemetryListener = (appPageUrl: string) =>
  Layer.succeed(
    TelemetryListener,
    TelemetryListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.telemetryChanged, encodeTelemetryView(view)),
    }),
  );

/**
 * Starts diagnostics apart from the other services, before the window, so
 * crashes during start-up are reported and the window's first ask is
 * answered at once. It lives as long as the scope it is started in.
 * Returns the window's handlers and the service itself, which the app's
 * crash and lifecycle hooks in `index.ts` call.
 */
export const startTelemetry = (appPageUrl: string, filePath: string, setup: TelemetrySetup) =>
  Effect.gen(function* () {
    const telemetry = Context.get(
      yield* Layer.build(
        Telemetry.layer(setup).pipe(
          Layer.provide([
            Layer.succeed(TelemetryFile, TelemetryFile.of(nodeTextFile(filePath))),
            electronTelemetryListener(appPageUrl),
            Layer.succeed(TelemetryTransport, makePostHogTransport(globalThis.fetch)),
          ]),
        ),
      ),
      Telemetry,
    );
    return {
      telemetry,
      handlers: yield* makeTelemetryIpcHandlers.pipe(Effect.provideService(Telemetry, telemetry)),
    };
  });

/** The app's version and the operating system's, as every main-process event carries them. */
export const electronTelemetryFacts = () => ({
  appVersion: app.getVersion(),
  osVersion: process.getSystemVersion(),
  arch: process.arch,
});

/** The platform every event names, from Node's. */
export const analyticsPlatformOf = (platform: NodeJS.Platform) =>
  platform === "darwin" ? "desktop-mac" : platform === "win32" ? "desktop-win" : "desktop-linux";

const report = (effect: Effect.Effect<void>) => void Effect.runFork(effect);

/**
 * Reports the main process's crashes and its children's: an uncaught
 * exception (through `uncaughtExceptionMonitor`, which leaves Electron's
 * own handling exactly as it was), an unhandled rejection (still logged
 * locally, as Electron's main process does without a listener), a window's page that
 * crashed, and a utility process (Studio's runner, indexer or sheets
 * engine) that ended on its own. Exits during a quit are expected and not
 * reported. Only the kind of exit and Electron's fixed reason go out.
 */
export const reportElectronCrashes = (
  telemetry: Telemetry["Service"],
  isQuitting: () => boolean,
) => {
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    report(
      telemetry.captureException(error, {
        source: origin === "unhandledRejection" ? "main-unhandled-rejection" : "main",
      }),
    );
  });
  process.on("unhandledRejection", (reason) => {
    // A listener here silences Node's own warning: keep the local log it gave.
    console.error("Unhandled promise rejection in the main process:", reason);
    report(telemetry.captureException(reason, { source: "main-unhandled-rejection" }));
  });
  app.on("render-process-gone", (_event, _webContents, details) => {
    if (details.reason === "clean-exit" || isQuitting()) {
      return;
    }
    report(
      telemetry.captureException(
        { _tag: "RenderProcessGone", message: `The window's page ended (${details.reason}).` },
        {
          source: "renderer-process-gone",
          properties: { reason: details.reason, exit_code: details.exitCode },
        },
      ),
    );
  });
  app.on("child-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || isQuitting()) {
      return;
    }
    report(
      telemetry.captureException(
        {
          _tag: "ChildProcessGone",
          message: `${details.serviceName ?? details.type} ended (${details.reason}).`,
        },
        {
          source: "child-process-gone",
          properties: {
            process_type: details.type,
            service: details.serviceName ?? null,
            reason: details.reason,
            exit_code: details.exitCode,
          },
        },
      ),
    );
  });
};
