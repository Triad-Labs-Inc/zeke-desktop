import {
  type ConnectionActivityEntry,
  type ConnectionRules,
  type ConnectionToolGroup,
  type ConnectionToolResponse,
  listedAppRules,
  type StudioApproval,
  type StudioPermissionMode,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import {
  type ConnectionCalls,
  makeConnectionCalls,
} from "../src/main/connections/connectionCalls.ts";
import type {
  ConnectedApp,
  ConnectionPorts,
  UpstreamAnswer,
} from "../src/main/connections/connectionPorts.ts";
import {
  fingerprintOfTool,
  nameConnectionTools,
  type OfferedTool,
} from "../src/main/connections/connectionTools.ts";
import type {
  CommittedRunEventDetail,
  RunnerProcessFactory,
} from "../src/main/studio/runnerSupervisorTypes.ts";
import type { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import type { StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  makeBaseTarget,
  makeFaultStoreLayer,
  makePairedRunnerFactory,
  makeStartPayload,
  makeTempDir,
  waitFor,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";

/**
 * Agents calling connected apps: a real store, supervisor and runner, with what the person
 * connected, and the apps themselves, kept in memory.
 */

export const home: StudioScope = { accountId: "account", workspaceId: "home" };
export const office: StudioScope = { accountId: "account", workspaceId: "work" };

const groups: Readonly<Record<string, ConnectionToolGroup>> = {
  find: "read",
  create: "write",
  erase: "delete",
};

export const offer = (
  name: string,
  description = "",
  group: ConnectionToolGroup = groups[name] ?? "write",
): OfferedTool => ({
  name,
  description,
  inputSchema: { type: "object" },
  group,
});

export const makeApp = (
  connectionId: string,
  more: Partial<ConnectedApp> = {},
  tools: ReadonlyArray<OfferedTool> = Object.keys(groups).map((name) => offer(name)),
): ConnectedApp => ({
  connectionId,
  appId: connectionId,
  name: connectionId,
  accountLabel: null,
  signInId: "first",
  status: "ready",
  seenStatus: "ready",
  workspaceIds: [home.workspaceId],
  rules: listedAppRules,
  isOnInNewThreads: true,
  stillAsksInFullAccess: false,
  acceptedTools: Object.fromEntries(tools.map((tool) => [tool.name, fingerprintOfTool(tool)])),
  catalog: tools.map((tool) => ({
    name: tool.name,
    title: tool.name,
    group: tool.group,
    fingerprint: fingerprintOfTool(tool),
  })),
  ...more,
});

/** What agents call a tool of `makeApp`'s apps, which tests write as `linear_create`. */
export const agentNameOf = (written: string): string => {
  const [connectionId = "", ...words] = written.split("_");
  const tool = { name: words.join("_"), title: "", group: "read" as const, fingerprint: "" };
  const [name] = nameConnectionTools([{ ...makeApp(connectionId), tools: [tool] }]).keys();
  return name ?? written;
};

export const withRules = (
  rules: Partial<ConnectionRules["groups"]>,
  tools: ConnectionRules["tools"] = {},
): ConnectionRules => ({ groups: { ...listedAppRules.groups, ...rules }, tools });

interface SentCall {
  readonly accountId: string;
  readonly connectionId: string;
  readonly signInId: string | null;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly answer: (answer: UpstreamAnswer) => void;
  readonly breakOff: () => void;
  /** Whether it may go out once more, as with a new token. */
  readonly mayLeaveAgain: () => boolean;
}

export const answered = (text: string): UpstreamAnswer => ({
  kind: "answered",
  content: [{ type: "text", text }],
  isError: false,
});

const choiceKey = (chatId: string, connectionId: string) => `${chatId} ${connectionId}`;
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/** Everything outside the check of calls, for tests to change at will. */
export const makeOutside = () => {
  const state = {
    apps: [makeApp("linear")] as ReadonlyArray<ConnectedApp>,
    /** By connection; what isn't here is offered as it was accepted. */
    offered: new Map<string, ReadonlyArray<OfferedTool>>(),
    unreachable: new Set<string>(),
    projects: new Map<string, ReadonlyArray<string>>(),
    /** By thread and connection. */
    choices: new Map<string, boolean>(),
    allowances: [] as Array<{
      readonly workspaceId: string;
      readonly chatId: string;
      readonly connectionId: string;
      readonly toolName: string;
      readonly fingerprint: string;
    }>,
    consentIn: new Set<string>(),
    isDirectoryBroken: false,
    isActivityBroken: false,
    /** Set, these never answer: the activity, saving an allowance, and a thread's choices. */
    isActivityStuck: false,
    /** Set, the activity is saved, and never says so. */
    isActivitySilent: false,
    isAllowingStuck: false,
    stuckChat: undefined as string | undefined,
    isSignedIn: true,
    openWorkspaces: new Set([home.workspaceId, office.workspaceId]),
    sent: [] as Array<SentCall>,
    /** Answers at once when set; otherwise the test answers each call. */
    reply: undefined as ((call: SentCall) => UpstreamAnswer) | undefined,
    /** Runs while a call is on its way to the app, before it leaves. */
    onItsWay: undefined as (() => Promise<unknown>) | undefined,
    /** The last list that came, or `null` once the app told of a change since. */
    lastList: undefined as ReadonlyArray<OfferedTool> | null | undefined,
    activity: new Map<string, ConnectionActivityEntry & { readonly workspaceId: string }>(),
    /** Runs between a check and the call it lets through. */
    beforeSending: undefined as (() => void) | undefined,
    listings: 0,
    /** Run each time an app is asked for its tools, before it answers. */
    onListing: undefined as (() => Promise<unknown>) | undefined,
    /** Set, the app takes for ever to say which tools it has. */
    isListingStuck: false,
    stuckSignal: undefined as AbortSignal | undefined,
  };
  const followers: Array<(change: { readonly accountId: string }) => Effect.Effect<void>> = [];
  const read = <A>(work: () => A) =>
    Effect.suspend(() =>
      state.isDirectoryBroken ? Effect.fail({ _tag: "Broken" as const }) : Effect.sync(work),
    );
  const save = (work: () => void) =>
    Effect.suspend(() => {
      if (state.isActivityStuck) return Effect.never;
      if (state.isActivityBroken) return Effect.fail({ _tag: "Broken" as const });
      const saving = Effect.sync(work);
      return state.isActivitySilent ? saving.pipe(Effect.andThen(Effect.never)) : saving;
    });
  const ports: ConnectionPorts = {
    directory: {
      list: (accountId) => read(() => (accountId === home.accountId ? state.apps : [])),
      changes: (follower) =>
        Effect.sync(() => {
          followers.push(follower);
        }),
      getConnectionProjects: (_, connectionId) =>
        read(() => state.projects.get(connectionId) ?? null),
      listConnectionChoices: (_, chatId) =>
        state.stuckChat === chatId
          ? Effect.never
          : read(() =>
              state.apps.flatMap(({ connectionId }) => {
                const isOn = state.choices.get(choiceKey(chatId, connectionId));
                return isOn === undefined ? [] : [{ connectionId, isOn }];
              }),
            ),
      listConnectionAllowances: ({ workspaceId }, chatId) =>
        read(() =>
          state.allowances.filter(
            (each) => each.chatId === chatId && each.workspaceId === workspaceId,
          ),
        ),
      allowConnectionTool: ({ workspaceId }, input) =>
        state.isAllowingStuck
          ? Effect.never
          : read(() => {
              state.allowances.push({ workspaceId, ...input });
            }),
      fullAccessMayUseApps: ({ workspaceId }) => read(() => state.consentIn.has(workspaceId)),
    },
    upstream: {
      listTools: async ({ connectionId }, signal) => {
        state.listings += 1;
        await state.onListing?.();
        if (state.isListingStuck) {
          state.stuckSignal = signal;
          await new Promise(() => {});
        }
        if (state.unreachable.has(connectionId)) throw new Error("unreachable");
        const app = state.apps.find((each) => each.connectionId === connectionId);
        return state.offered.get(connectionId) ?? app?.catalog.map(({ name }) => offer(name)) ?? [];
      },
      callTool: async ({ mayLeave, ...call }, signal) => {
        await state.onItsWay?.();
        if (!mayLeave(state.lastList)) return { kind: "not_sent", error: "unavailable" };
        return new Promise((resolve, reject) => {
          const sent: SentCall = {
            ...call,
            signal,
            answer: resolve,
            breakOff: () => reject(new Error("broken off")),
            mayLeaveAgain: mayLeave,
          };
          state.sent.push(sent);
          if (state.reply !== undefined) resolve(state.reply(sent));
        });
      },
    },
    activity: {
      recordConnectionActivity: ({ workspaceId }, entry) =>
        save(() => {
          if (!state.activity.has(entry.activityId)) {
            state.activity.set(entry.activityId, { ...entry, workspaceId });
          }
          if (entry.finishedAt === null) state.beforeSending?.();
        }),
      finishConnectionActivity: (_, { activityId, outcome, finishedAt, details }) =>
        save(() => {
          const entry = state.activity.get(activityId);
          if (entry !== undefined)
            state.activity.set(activityId, { ...entry, outcome, finishedAt, details });
        }),
    },
    workspaces: {
      opened: () => Effect.void,
      closing: () => Effect.void,
      inOpen: (_, work) => work,
    },
  };
  /** Changes an app as the person does in Settings, and tells whoever follows. */
  const change = (connectionId: string, more: Partial<ConnectedApp> | null) => {
    state.apps = state.apps.flatMap((app) =>
      app.connectionId !== connectionId ? [app] : more === null ? [] : [{ ...app, ...more }],
    );
    return Effect.runPromise(
      Effect.forEach(followers, (follower) => follower({ accountId: home.accountId }), {
        discard: true,
      }),
    );
  };
  return {
    state,
    ports,
    change,
    choose: (chatId: string, connectionId: string, isOn: boolean) => {
      state.choices.set(choiceKey(chatId, connectionId), isOn);
    },
    outcomes: () => Array.from(state.activity.values(), ({ outcome }) => outcome),
  };
};

export interface StartedRun {
  readonly chatId: string;
  readonly run: StudioRun;
  readonly input: AdapterRunInput;
  readonly call: (
    tool: string,
    args?: unknown,
    signal?: AbortSignal,
  ) => Promise<ConnectionToolResponse>;
}

export interface World extends ReturnType<typeof makeOutside> {
  readonly calls: ConnectionCalls;
  readonly store: StudioStoreService;
  readonly supervisor: Effect.Success<typeof RunnerSupervisor>;
  /** Everything main told about runs and approvals, in order. */
  readonly told: ReadonlyArray<CommittedRunEventDetail>;
  readonly crashRunner: () => void;
  readonly startRun: (options?: {
    readonly scope?: StudioScope;
    readonly mode?: StudioPermissionMode;
    readonly chatId?: string;
    readonly projectId?: string;
  }) => Promise<StartedRun>;
  readonly runOf: (runId: string, scope?: StudioScope) => Promise<StudioRun | undefined>;
  /** The open questions of a run, once there are `count`. */
  readonly questions: (runId: string, count?: number) => Promise<ReadonlyArray<StudioApproval>>;
  readonly decide: (
    approval: StudioApproval,
    decision?: "approved" | "denied",
  ) => Promise<StudioApproval>;
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

export const targetWith = (permissionMode: StudioPermissionMode) => {
  const target = makeBaseTarget();
  return { ...target, options: { ...target.options, permissionMode } };
};

export const inWorld = (
  body: (world: World) => Promise<void>,
  {
    overrideStore = () => ({}),
    wrapRunner = (factory) => factory,
    ...options
  }: {
    readonly callTimeoutMillis?: number;
    readonly portTimeoutMillis?: number;
    readonly overrideStore?: (real: StudioStoreService) => Partial<StudioStoreService>;
    readonly wrapRunner?: (factory: RunnerProcessFactory) => RunnerProcessFactory;
  } = {},
): Promise<void> => {
  const runs: Array<AdapterRunInput> = [];
  const adapter: HarnessAdapter = {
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
  };
  const paired = makePairedRunnerFactory({ adapters: () => [adapter] });
  const outside = makeOutside();
  const root = makeTempDir();
  let requests = 0;
  return Effect.runPromise(
    withReadySupervisor(
      root,
      { spawnRunner: wrapRunner(paired.factory) },
      ({ store, supervisor }) =>
        Effect.gen(function* () {
          yield* store.openScope(home);
          yield* store.openScope(office);
          const calls = yield* makeConnectionCalls({
            ...outside.ports,
            store,
            supervisor,
            isScopeOpen: ({ workspaceId }) => outside.state.openWorkspaces.has(workspaceId),
            isSignedIn: () => Effect.sync(() => outside.state.isSignedIn),
            ...options,
          });
          supervisor.setConnectionHandler?.(calls);
          const told: Array<CommittedRunEventDetail> = [];
          supervisor.subscribe((event) => {
            if (event.kind === "committed" && event.detail !== undefined) told.push(event.detail);
          });
          const world: World = {
            ...outside,
            calls,
            store,
            supervisor,
            told,
            run,
            crashRunner: () => paired.crashCurrent(),
            startRun: async ({ scope = home, mode = "supervised", chatId, projectId } = {}) => {
              requests += 1;
              const id =
                chatId ??
                (
                  await run(
                    store.createChat(scope, {
                      title: "Spring",
                      ...(projectId === undefined ? {} : { projectId }),
                    }),
                  )
                ).chatId;
              const started = await run(
                store.startRun(scope, {
                  chatId: id,
                  clientRequestId: `request-${requests}`,
                  prompt: "Go",
                  target: targetWith(mode),
                }),
              );
              await run(supervisor.dispatchRun(scope, makeStartPayload(started.run, "Go", root)));
              await waitFor(() => runs.some(({ runId }) => runId === started.run.runId));
              const input = runs.find(({ runId }) => runId === started.run.runId);
              const tools = input?.connectionTools;
              if (input === undefined || tools === undefined) throw new Error("no connected apps");
              return {
                chatId: id,
                run: started.run,
                input,
                call: (tool, args = {}, signal = new AbortController().signal) =>
                  tools.call(agentNameOf(tool), args, signal),
              };
            },
            runOf: (runId, scope = home) => run(store.getRun(scope, runId)),
            questions: async (runId, count = 1) => {
              const open = () => run(store.listApprovals(home, { runId, pendingOnly: true }));
              await waitFor(async () => (await open()).length === count);
              return open();
            },
            decide: ({ approvalId, runId }, decision = "approved") =>
              run(supervisor.decideApproval(home, { approvalId, runId, decision })),
          };
          yield* Effect.promise(() => body(world));
        }).pipe(Effect.scoped),
      makeFaultStoreLayer(root, overrideStore),
    ),
  );
};
