import type { DesktopBuild } from "@zeke/shared";
import { app, powerMonitor } from "electron";
import { Context, Effect, Layer } from "effect";
import { homedir } from "node:os";
import path from "node:path";
import { electronSystemBrowser } from "../accounts/electronServices.ts";
import { StudioConnections } from "../connections/connectionPorts.ts";
import { DocSocket } from "../docs/DocSocket.ts";
import { openNetWebSocket } from "../docs/netWebSocket.ts";
import { electronPlaceListener } from "../electronPlaceListener.ts";
import { electronClipboard } from "../members/electronServices.ts";
import { electronNotifier } from "../notifications/electronServices.ts";
import {
  confirmActiveStudioRuns,
  electronStudioListener,
  electronStudioMachineLoadListener,
  makeElectronIndexWorkerFactory,
  makeElectronRunnerFactory,
  makeElectronSheetsWorkerFactory,
} from "./electronRunner.ts";
import { electronStudioFileShell } from "./electronStudioFileShell.ts";
import { MachineReadings } from "./MachineReadings.ts";
import { RunnerSupervisor, type RunnerSupervisorService } from "./RunnerSupervisor.ts";
import { makeShutdownCoordinator } from "./ShutdownCoordinator.ts";
import { studioFolderName, StudioStore, type StudioStoreService } from "./store/StudioStore.ts";
import { isStudioEnabled, Studio, StudioConfig } from "./Studio.ts";
import { createElectronBoardPreviewRenderer } from "./studioBoardPreview.ts";
import { makeFileStudioModelCache } from "./studioCapabilityCache.ts";
import { StudioMachineLoad } from "./StudioMachineLoad.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  studioRootForBuild,
} from "./StudioDirectories.ts";
import { studioSpaceWritingLayer } from "./studioSpaceWritingLayer.ts";
import { studioNoticesLayer, studioSendingLayer } from "./studioSendingLayer.ts";
import { studioWorkspaceLayer } from "./studioWorkspaceLayer.ts";

/**
 * Electron main-process bootstrap for Agentic Studio:
 * - Starts `StudioStore` + `RunnerSupervisor` in the app's root scope.
 * - Wires `powerMonitor` suspend/resume to `RunnerSupervisor`.
 * - Owns the unified `ShutdownCoordinator` shared by `before-quit` and
 *   `Updates.install` (including resetting `installingUpdate` on failed update).
 * - Builds the scoped `Studio` + `StudioDirectories` service layer.
 */

export interface StudioDocSyncHooks {
  readonly needsSave: () => boolean;
  readonly saveNow: () => Promise<void>;
}

export interface StudioBootstrap {
  readonly store: StudioStoreService;
  readonly supervisor: RunnerSupervisorService;
  readonly enabled: boolean;
  readonly hasActiveRuns: () => boolean;
  readonly setActiveRunCountSource: (getCount: () => number) => void;
  readonly setDocSyncHooks: (hooks: StudioDocSyncHooks) => void;
  readonly updateInstallHooks: {
    readonly beforeInstall: Effect.Effect<"proceed" | "cancelled">;
    readonly onInstallFailed: Effect.Effect<void>;
  };
}

export const startStudioBootstrap = (options: {
  readonly storageRoot: string;
  readonly runnerScriptPath: string;
  readonly onQuittingChanged: (quitting: boolean) => void;
  readonly onResetInstallingUpdate: () => void;
  /** Has the windows save their open Studio editors; see `ShutdownCoordinator`. */
  readonly saveStudioEditors?: () => Promise<void>;
  /** Sends the diagnostics still in flight before the app exits; see `ShutdownCoordinator`. */
  readonly flushTelemetry?: () => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
}) =>
  Effect.gen(function* () {
    const enabled = isStudioEnabled(options.env ?? process.env);
    const storeLayer = StudioStore.layer({ storageRoot: options.storageRoot });
    const supervisorLayer = RunnerSupervisor.layer({
      spawnRunner: makeElectronRunnerFactory(options.runnerScriptPath),
    }).pipe(Layer.provideMerge(storeLayer));
    const serviceContext = yield* Layer.build(supervisorLayer);
    const store = Context.get(serviceContext, StudioStore);
    const supervisor = Context.get(serviceContext, RunnerSupervisor);
    const context = yield* Effect.context();
    const runFork = Effect.runForkWith(context);
    const runPromise = Effect.runPromiseWith(context);

    if (enabled) {
      yield* supervisor.start;
    }

    const onSuspend = () => {
      runFork(supervisor.onSuspend);
    };
    const onResume = () => {
      runFork(supervisor.onResume);
    };
    powerMonitor.on("suspend", onSuspend);
    powerMonitor.on("resume", onResume);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        powerMonitor.off("suspend", onSuspend);
        powerMonitor.off("resume", onResume);
      }),
    );

    let docSyncHooks: StudioDocSyncHooks | null = null;
    let studioActiveRunCount: (() => number) | null = null;
    const getActiveRunCount = () =>
      Math.max(supervisor.activeRunCount(), studioActiveRunCount?.() ?? 0);
    const shutdownCoordinator = makeShutdownCoordinator({
      getActiveRunCount,
      needsDocSave: () => docSyncHooks?.needsSave() ?? false,
      confirmActiveRuns: confirmActiveStudioRuns,
      saveDocSync: () => docSyncHooks?.saveNow() ?? Promise.resolve(),
      shutdownRunner: () => runPromise(supervisor.shutdown(2_000)),
      checkpointStudio: () => runPromise(store.checkpointAll),
      ...(options.flushTelemetry === undefined ? {} : { flushTelemetry: options.flushTelemetry }),
      ...(options.saveStudioEditors === undefined
        ? {}
        : { saveStudioEditors: options.saveStudioEditors }),
      quit: () => app.quit(),
      onQuittingChanged: options.onQuittingChanged,
      withinMillis: 4_000,
    });

    const onBeforeQuit = (event: Electron.Event) => {
      shutdownCoordinator.onBeforeQuit(event);
    };
    app.on("before-quit", onBeforeQuit);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        app.off("before-quit", onBeforeQuit);
      }),
    );

    const bootstrap: StudioBootstrap = {
      store,
      supervisor,
      enabled,
      hasActiveRuns: () => getActiveRunCount() > 0,
      setActiveRunCountSource: (getCount) => {
        studioActiveRunCount = getCount;
      },
      setDocSyncHooks: (hooks) => {
        docSyncHooks = hooks;
      },
      updateInstallHooks: {
        beforeInstall: Effect.promise(() => shutdownCoordinator.prepareForUpdateInstall()),
        onInstallFailed: Effect.sync(() => {
          options.onResetInstallingUpdate();
          shutdownCoordinator.resetAfterFailedUpdate();
        }),
      },
    };
    return bootstrap;
  });

/** Studio's folders. One layer, which Connections shares to know the folders people linked. */
export const studioDirectoriesLayer = (options: {
  readonly build: DesktopBuild;
  readonly storageFolder: string;
  readonly storageRoot: string;
}) =>
  StudioDirectories.layer.pipe(
    Layer.provide([
      Layer.succeed(
        StudioDirectoriesConfig,
        StudioDirectoriesConfig.of({
          studioRoot: studioRootForBuild(homedir(), options.build),
          buildServerKey: `${options.build}:${options.storageFolder}`,
          storeDir: path.join(options.storageRoot, studioFolderName),
          deniedSourceRoots: [options.storageRoot, app.getPath("userData")],
        }),
      ),
      electronStudioFileShell,
    ]),
  );

export const studioServiceLayer = (options: {
  readonly directories: ReturnType<typeof studioDirectoriesLayer>;
  readonly storageRoot: string;
  /** Where Studio's agents read channels and Spaces (`studioWorkspaceLayer.ts`). */
  readonly serverAddress: string | undefined;
  readonly appPageUrl: string;
  /** `board-preview.html` beside the app's page. */
  readonly boardPreviewPageUrl: string;
  readonly bootstrap: Pick<StudioBootstrap, "store" | "supervisor" | "enabled">;
}) => {
  const modelCache = makeFileStudioModelCache(
    path.join(options.storageRoot, "studio-model-cache.json"),
  );
  const indexWorkerPath = path.join(import.meta.dirname, "studioIndexWorker.js");
  const sheetsWorkerPath = path.join(import.meta.dirname, "studioSheetsWorker.js");
  const store = Layer.succeed(StudioStore, options.bootstrap.store);
  const supervisor = Layer.succeed(RunnerSupervisor, options.bootstrap.supervisor);
  const studio = Studio.layer.pipe(
    Layer.provide([
      store,
      supervisor,
      Layer.effect(
        StudioConfig,
        Effect.map(StudioConnections, ({ ports }) =>
          StudioConfig.of({
            enabled: options.bootstrap.enabled,
            modelCache,
            indexWorkerFactory: makeElectronIndexWorkerFactory(indexWorkerPath),
            sheetsWorkerFactory: makeElectronSheetsWorkerFactory(sheetsWorkerPath),
            boardPreviewRenderer: createElectronBoardPreviewRenderer(options.boardPreviewPageUrl),
            ...(ports === undefined ? {} : { connections: ports }),
          }),
        ),
      ),
      electronStudioListener(options.appPageUrl),
      electronSystemBrowser,
      electronClipboard,
      options.directories,
      studioWorkspaceLayer({ serverAddress: options.serverAddress }).pipe(
        Layer.provide(DocSocket.layerWith(openNetWebSocket)),
      ),
      studioSendingLayer,
      studioSpaceWritingLayer,
      studioNoticesLayer.pipe(
        Layer.provide([
          electronNotifier(options.appPageUrl),
          electronPlaceListener(options.appPageUrl),
        ]),
      ),
    ]),
  );
  return StudioMachineLoad.layer.pipe(
    Layer.provide([
      store,
      supervisor,
      options.directories,
      MachineReadings.layer,
      electronStudioMachineLoadListener(options.appPageUrl),
    ]),
    Layer.provideMerge(studio),
  );
};
