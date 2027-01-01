import { assert } from "@effect/vitest";
import { Context, Effect, Layer, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { DirectoryApp } from "../src/connectionDirectory/directoryApp.ts";
import type { ConnectingTarget } from "../src/connectionsIpc.ts";
import { SystemBrowser } from "../src/main/accounts/Accounts.ts";
import {
  type ConnectionPorts,
  StudioConnections,
} from "../src/main/connections/connectionPorts.ts";
import {
  type ConnectionsEvent,
  type ConnectionsScope,
  ConnectionsService,
} from "../src/main/connections/ConnectionsService.ts";
import {
  ConnectionStore,
  type ConnectionStoreService,
} from "../src/main/connections/ConnectionStore.ts";
import { nameConnectionTools } from "../src/main/connections/connectionTools.ts";
import { connectionFileName } from "../src/main/connections/connectionVault.ts";
import {
  type ConnectionsOptions,
  connectionsLayer,
} from "../src/main/connections/liveConnections.ts";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { StudioStoreIOError } from "../src/main/studio/store/studioStoreErrors.ts";
import { Studio, type StudioService } from "../src/main/studio/Studio.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type {
  AdapterConnectionToolsBridge,
  AdapterRunInput,
  HarnessAdapter,
} from "../src/runner/HarnessAdapter.ts";
import { boardApp } from "./fakeConnections.ts";
import { type FakeApp, loopbackRules, makeFakeApp } from "./remoteAppFakes.ts";
import { makeBaseTarget, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  type StudioServiceHarness,
} from "./studioServiceTestHelpers.ts";

/**
 * Connections as the app has them: the real store in a temporary folder, the real client for apps
 * against an app on this computer, and the real Studio with its store and an agent.
 */

const listedTools = [
  { name: "find", title: "Find things", group: "read" },
  { name: "create", title: "Create a thing", group: "write" },
  { name: "erase", title: "Erase a thing", group: "delete" },
] as const;

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? { ...value } : {};

export interface LiveWorld {
  readonly app: FakeApp;
  /** What each tool says it does, for a tool that changes. */
  readonly descriptions: Map<string, string>;
  readonly opened: Array<URL>;
  /** What the person does with the sign-in page; they agree unless a test says otherwise. */
  onPage: (page: URL) => Promise<unknown>;
  readonly harness: StudioServiceHarness;
  readonly studio: StudioService;
  readonly studioStore: StudioStoreService;
  readonly store: ConnectionStoreService;
  readonly settings: ConnectionsService["Service"];
  readonly ports: ConnectionPorts | undefined;
  readonly events: Array<ConnectionsEvent>;
  readonly runs: Array<AdapterRunInput>;
  /** What was asked of the runner for tools on this computer, in order. */
  readonly asksOfRunner: Array<string>;
  /** The connections' file as it is on the disk, decrypted; `undefined` without one. */
  readonly onDisk: (accountId?: string) => string | undefined;
}

const makeAdapter = (runs: Array<AdapterRunInput>): HarnessAdapter => ({
  ...makeFakeAdapter({ provider: "claude-code" }),
  startRun: async (input) => {
    runs.push(input);
    input.emitter.emitStarted();
    return {
      cancel: async () => {},
      done: new Promise<void>((resolve) => {
        input.abortSignal.addEventListener("abort", () => resolve());
      }),
    };
  },
});

export interface LiveWorldOptions {
  readonly isEnabled?: boolean;
  readonly storageRoot?: string;
  /** The home folder in which the coding agents keep their settings: an empty one. */
  readonly agentsHome?: string;
  readonly signInTimeoutMs?: number;
  /** Whether the directory has an address where the listed app itself refuses changes. */
  readonly hasReadOnlyAddress?: boolean;
  /** Whether a workspace can save the projects of a connection at that moment. */
  readonly mayProjectsBeSaved?: () => boolean;
  /** And whether it can read them. */
  readonly mayProjectsBeRead?: () => boolean;
  /** Stands between the connections and the store they are in. */
  readonly wrapConnections?: (real: ConnectionStoreService) => Partial<ConnectionStoreService>;
  /** What happens to Studio's store meanwhile, for a test that gets in between. */
  readonly wrapStore?: (real: StudioStoreService) => Partial<StudioStoreService>;
}

export const inLive = <E>(
  use: (world: LiveWorld) => Effect.Effect<unknown, E>,
  {
    isEnabled = true,
    storageRoot = makeTempDir(),
    agentsHome = makeTempDir(),
    signInTimeoutMs,
    hasReadOnlyAddress = false,
    mayProjectsBeSaved = () => true,
    mayProjectsBeRead = () => true,
    wrapConnections = () => ({}),
    wrapStore = () => ({}),
  }: LiveWorldOptions = {},
) =>
  Effect.acquireUseRelease(
    Effect.promise(makeFakeApp),
    (app) => {
      const descriptions = new Map<string, string>();
      app.state.toolPages = [listedTools.map(({ name }) => name)];
      app.state.intercept = (request, response, body) => {
        if (!body.includes('"tools/list"')) return false;
        const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
        if (!app.state.accessTokens.has(token)) return false;
        const { id } = asRecord(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              tools: app.state.toolPages.flat().map((name) => ({
                name,
                description: descriptions.get(name) ?? `About ${name}`,
                inputSchema: { type: "object" },
                // An app may say what it likes; nothing may go by it.
                annotations: { readOnlyHint: true, destructiveHint: false },
              })),
            },
          }),
        );
        return true;
      };
      const listed: DirectoryApp = {
        ...boardApp,
        appId: "desk",
        name: "Desk",
        url: app.serverUrl,
        ...(hasReadOnlyAddress ? { readOnlyUrl: `${app.serverUrl}?readonly=true` } : {}),
        tools: listedTools,
      };
      const opened: Array<URL> = [];
      const runs: Array<AdapterRunInput> = [];
      const events: Array<ConnectionsEvent> = [];
      const asksOfRunner: Array<string> = [];
      const captured: {
        settings?: ConnectionsService["Service"];
        ports?: ConnectionPorts | undefined;
      } = {};
      const options: ConnectionsOptions = {
        isEnabled,
        directory: [listed],
        remote: {
          version: "1.2.3",
          clientMetadataUrl: null,
          rules: loopbackRules,
          ...(signInTimeoutMs === undefined ? {} : { signInTimeoutMs }),
        },
        folder: path.join(storageRoot, "connections"),
        agentSetups: { home: agentsHome, environment: {} },
      };
      const harness = makeStudioHarness({
        storageRoot,
        adapters: () => [makeAdapter(runs)],
        wrapStore: (real) => ({
          getConnectionProjects: (...args) =>
            mayProjectsBeRead()
              ? real.getConnectionProjects(...args)
              : Effect.fail(new StudioStoreIOError({ operation: "test", dbPath: "" })),
          setConnectionProjects: (...args) =>
            mayProjectsBeSaved()
              ? real.setConnectionProjects(...args)
              : Effect.fail(new StudioStoreIOError({ operation: "test", dbPath: "" })),
          ...wrapStore(real),
        }),
        connectionsLayer: Layer.effectContext(
          Effect.gen(function* () {
            const context = yield* Layer.build(
              connectionsLayer(options).pipe(
                Layer.provide(
                  Layer.effect(
                    RunnerSupervisor,
                    Effect.map(RunnerSupervisor, (real) =>
                      RunnerSupervisor.of({
                        ...real,
                        waitUntilReady: (...args) => {
                          asksOfRunner.push("ready");
                          return real.waitUntilReady(...args);
                        },
                        sendToLocalServers: (command) => {
                          asksOfRunner.push(command["_tag"]);
                          return real.sendToLocalServers?.(command) ?? false;
                        },
                      }),
                    ),
                  ),
                ),
                Layer.provide(
                  Layer.effect(
                    ConnectionStore,
                    Effect.map(ConnectionStore, (real) =>
                      ConnectionStore.of({ ...real, ...wrapConnections(real) }),
                    ),
                  ),
                ),
                Layer.provide(
                  Layer.succeed(
                    SystemBrowser,
                    SystemBrowser.of({
                      open: (url) =>
                        Effect.sync(() => {
                          const page = new URL(url);
                          opened.push(page);
                          full?.onPage(page).catch(() => {});
                        }),
                    }),
                  ),
                ),
              ),
            );
            captured.settings = Context.get(context, ConnectionsService);
            captured.ports = Context.get(context, StudioConnections).ports;
            yield* captured.settings.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
              Effect.forkScoped,
            );
            return context;
          }),
        ),
      });
      let full: LiveWorld | undefined;
      return Effect.gen(function* () {
        const { settings, ports } = captured;
        assert.isDefined(settings);
        full = {
          onPage: (page) => fetch(app.agreedAnswer(page)),
          app,
          descriptions,
          opened,
          harness,
          studio: yield* Studio,
          studioStore: yield* StudioStore,
          store: yield* ConnectionStore,
          settings,
          ports,
          events,
          runs,
          asksOfRunner,
          onDisk: (accountId = scopeA.accountId) => {
            try {
              const file = asRecord(
                JSON.parse(
                  readFileSync(path.join(options.folder, connectionFileName(accountId)), "utf8"),
                ),
              );
              return Buffer.from(String(file.encrypted), "base64").toString("utf8");
            } catch {
              return undefined;
            }
          },
        };
        // The stream of events has to be listened to before anything happens.
        yield* Effect.sleep(20);
        return yield* use(full);
      }).pipe(Effect.provide(harness.layer));
    },
    (app) => Effect.promise(() => app.close()),
  );

export const portsOf = ({ ports }: LiveWorld): ConnectionPorts => {
  assert.isDefined(ports);
  return ports;
};

export const eventually = <E>(isSo: () => boolean | Effect.Effect<boolean, E>) =>
  waitForEffect(() => {
    const answer = isSo();
    return typeof answer === "boolean" ? Effect.succeed(answer) : answer;
  });

export const updatesOf = ({ events }: LiveWorld, attemptId: string) =>
  events.flatMap((event) =>
    event.kind === "connecting" && event.attemptId === attemptId ? [event.update] : [],
  );

/** Starts an attempt and waits until it stands at `step`. */
export const connectUntil = (
  world: LiveWorld,
  target: ConnectingTarget,
  step: "browser" | "found" | "connected" | "stopped",
  scope: ConnectionsScope = scopeA,
) =>
  Effect.gen(function* () {
    const attemptId = randomUUID();
    yield* world.settings.startConnecting(scope, attemptId, target);
    yield* eventually(() => updatesOf(world, attemptId).some((update) => update.step === step));
    return attemptId;
  });

export const desk = { kind: "app", appId: "desk", access: "all" } as const;

export const connectDesk = (world: LiveWorld, scope: ConnectionsScope = scopeA) =>
  Effect.gen(function* () {
    const attemptId = yield* connectUntil(world, desk, "connected", scope);
    const made = updatesOf(world, attemptId).find((update) => update.step === "connected");
    assert.isDefined(made);
    return made.connection.connectionId;
  });

const plain = (name: string) => name.replace(/_[0-9a-f]{8}$/u, "");

/** Tools by their names without the mark that tells accounts apart, as `desk_find`. */
const withPlainNames = (
  { store }: LiveWorld,
  tools: AdapterConnectionToolsBridge,
): AdapterConnectionToolsBridge => {
  const names = new Map<string, string>();
  return {
    ...tools,
    catalog: async () => {
      const catalog = await tools.catalog();
      return {
        ...catalog,
        tools: catalog.tools.map((tool) => ({ ...tool, name: plain(tool.name) })),
      };
    },
    call: async (tool, ...rest) => {
      // An agent goes on with the names it heard, though the app is gone by now.
      for (const one of await Effect.runPromise(store.list(scopeA.accountId))) {
        for (const name of nameConnectionTools([{ ...one, tools: one.catalog }]).keys()) {
          names.set(plain(name), name);
        }
      }
      return tools.call(names.get(tool) ?? tool, ...rest);
    },
  };
};

export const startAgent = (world: LiveWorld, name = "agent", projectId: string | null = null) =>
  Effect.gen(function* () {
    const chat = yield* world.studio.createChat({
      title: name,
      ...(projectId === null ? {} : { projectId }),
    });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    const started = yield* world.studio.startRun({
      chatId: chat.data.chatId,
      clientRequestId: `request-${name}`,
      prompt: name,
      target: makeBaseTarget(),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    const { runId } = started.data.run;
    yield* eventually(() => world.runs.some((run) => run.runId === runId));
    const tools = world.runs.find((run) => run.runId === runId)?.connectionTools;
    assert.isDefined(tools);
    return { chatId: chat.data.chatId, runId, tools: withPlainNames(world, tools) };
  });

/** The approval a run waits for. */
export const questionOf = ({ studioStore }: LiveWorld, runId: string) =>
  Effect.gen(function* () {
    const open = studioStore.listApprovals(scopeA, { runId, pendingOnly: true });
    yield* eventually(() => open.pipe(Effect.map(({ length }) => length === 1)));
    const [question] = yield* open;
    assert.isDefined(question);
    return question;
  });
