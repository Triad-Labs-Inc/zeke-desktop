import { assert, describe, it } from "@effect/vitest";
import type { ConnectionToolResponse, StudioPermissionMode } from "@zeke/shared";
import { Context, Deferred, Effect, Fiber, Layer } from "effect";
import { afterEach, vi } from "vitest";
import type {
  ConnectedApp,
  ConnectionDirectoryPort,
} from "../src/main/connections/connectionPorts.ts";
import {
  StudioStore,
  type StudioStoreError,
  StudioStoreIOError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { agentNameOf, answered, makeApp, makeOutside, targetWith } from "./connectionWorld.ts";
import { cleanupTempDirs, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

/** Connected apps in the whole of Studio: slots, the thread's yes, and signing out. */

afterEach(cleanupTempDirs);

const start = (name: string, mode: StudioPermissionMode = "supervised") =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ title: name });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    const started = yield* studio.startRun({
      chatId: chat.data.chatId,
      clientRequestId: `request-${name}`,
      prompt: name,
      target: targetWith(mode),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    return started.data.run.runId;
  });

const makeWorld = (hasApps = true, portTimeoutMillis = 5_000) => {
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
  const outside = makeOutside();
  outside.state.apps = [makeApp("linear", { workspaceIds: [scopeA.workspaceId] })];
  /** Studio's own, which is what the real directory reads for a workspace. */
  const kept: { store: StudioStoreService | undefined } = { store: undefined };
  const fromStore = <A>(read: (store: StudioStoreService) => Effect.Effect<A, StudioStoreError>) =>
    Effect.suspend(() =>
      kept.store === undefined ? Effect.die(new Error("no store yet")) : read(kept.store),
    );
  /** Set, the list never answers, as while the keychain asks the person something. */
  const keychain = { isStuck: false };
  const directory: ConnectionDirectoryPort = {
    ...outside.ports.directory,
    list: (accountId) =>
      Effect.suspend(() => {
        if (keychain.isStuck) return Effect.never;
        return Effect.succeed(accountId === scopeA.accountId ? outside.state.apps : []);
      }),
    getConnectionProjects: (scope, connectionId) =>
      fromStore((store) => store.getConnectionProjects(scope, connectionId)),
    listConnectionChoices: (scope, chatId) =>
      fromStore((store) => store.listConnectionChoices(scope, chatId)),
    fullAccessMayUseApps: (scope) =>
      fromStore((store) => store.getSettings(scope)).pipe(
        Effect.map((settings) => settings.fullAccessMayUseApps === true),
      ),
  };
  /** Done once, between a check and the call it lets through. */
  const between: { work: Effect.Effect<unknown> | undefined } = { work: undefined };
  const { activity } = outside.ports;
  /** Done once settings are saved, before Studio goes on. */
  const saved: { work: Effect.Effect<unknown> } = { work: Effect.void };
  const connections = {
    ...outside.ports,
    directory,
    portTimeoutMillis,
    activity: {
      ...activity,
      recordConnectionActivity: (...entry: Parameters<typeof activity.recordConnectionActivity>) =>
        Effect.suspend(() => {
          const { work } = between;
          between.work = undefined;
          return work ?? Effect.void;
        }).pipe(Effect.andThen(activity.recordConnectionActivity(...entry))),
    },
  };
  const harness = makeStudioHarness({
    adapters: () => [adapter],
    ...(hasApps ? { connections } : {}),
    wrapStore: (real) => ({
      updateSettings: (...change) =>
        real.updateSettings(...change).pipe(Effect.tap(() => Effect.suspend(() => saved.work))),
    }),
  });
  const toolsOf = (runId: string) =>
    waitForEffect(() => Effect.sync(() => runs.some((run) => run.runId === runId))).pipe(
      Effect.map(() => {
        const tools = runs.find((run) => run.runId === runId)?.connectionTools;
        return tools === undefined
          ? undefined
          : {
              ...tools,
              call: (tool: string, args: unknown, signal: AbortSignal) =>
                tools.call(agentNameOf(tool), args, signal),
            };
      }),
    );
  /** Changes an app as Settings does, which tells Studio. */
  const change = (more: Partial<ConnectedApp> | null) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => outside.change("linear", more));
      yield* (yield* Studio).connectionsChanged(scopeA.accountId);
    });
  const layer = harness.layer.pipe(
    Layer.tap((context) =>
      Effect.sync(() => {
        kept.store = Context.get(context, StudioStore);
      }),
    ),
  );
  return {
    harness: { ...harness, layer },
    outside,
    keychain,
    between,
    saved,
    runs,
    toolsOf,
    change,
  };
};

const openQuestion = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const open = store.listApprovals(scopeA, { runId, pendingOnly: true });
    yield* waitForEffect(() => open.pipe(Effect.map(({ length }) => length === 1)));
    const [question] = yield* open;
    return question?.approvalId ?? "";
  });

const chatOf = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return (yield* store.getRun(scopeA, runId))?.chatId ?? "";
  });

/** A question once it is no longer open. */
const closedQuestion = (approvalId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const read = store.getApproval(scopeA, approvalId);
    yield* waitForEffect(() => read.pipe(Effect.map((approval) => approval?.status === "expired")));
    return yield* read;
  });

describe("connected apps in Studio", () => {
  it.live("gives its slot to another thread while a run asks, and allows a tool for it", () => {
    const { harness, outside, runs, toolsOf } = makeWorld();
    outside.state.reply = () => answered("made");
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* studio.updateSettings({ maxRunningThreads: 1 });
      const asking = yield* start("asking");
      const tools = yield* toolsOf(asking);
      const waiting = yield* start("waiting");
      assert.isFalse(runs.some(({ runId }) => runId === waiting));
      let response: ConnectionToolResponse | undefined;
      void tools
        ?.call("linear_create", {}, new AbortController().signal)
        .then((answer) => (response = answer));
      const approvalId = yield* openQuestion(asking);
      yield* toolsOf(waiting);
      const allowed = yield* studio.allowConnectionToolForThread({ runId: asking, approvalId });
      assert.isTrue(allowed.ok && allowed.data.isAllowedForThread);
      yield* waitForEffect(() => Effect.sync(() => response?.ok === true));
      assert.strictEqual(outside.state.allowances.length, 1);
      const again = yield* studio.allowConnectionToolForThread({ runId: asking, approvalId });
      assert.isFalse(again.ok);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("ends the question and the call under way when the person signs out", () => {
    const { harness, outside, toolsOf } = makeWorld();
    return Effect.gen(function* () {
      const runId = yield* start("leaving");
      const tools = yield* toolsOf(runId);
      const { signal } = new AbortController();
      tools?.call("linear_create", {}, signal).catch(() => undefined);
      tools?.call("linear_find", {}, signal).catch(() => undefined);
      yield* openQuestion(runId);
      yield* waitForEffect(() => Effect.sync(() => outside.state.sent.length === 1));
      yield* harness.signOutAccount(scopeA.accountId);
      assert.isTrue(outside.state.sent[0]?.signal.aborted);
      assert.deepStrictEqual(outside.outcomes().toSorted(), ["expired", "unknown"]);
      assert.isTrue(
        Array.from(outside.state.activity.values()).every(({ finishedAt }) => finishedAt !== null),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("has no apps, and answers so, unless they are given to it", () => {
    const { harness, toolsOf } = makeWorld(false);
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const tools = yield* toolsOf(yield* start("plain"));
      const catalog = yield* Effect.promise(async () => tools?.catalog());
      assert.deepStrictEqual(catalog, { tools: [], notice: null });
      const answer = yield* Effect.promise(async () =>
        tools?.call("linear_find", {}, new AbortController().signal),
      );
      assert.isTrue(answer?.ok === false && answer.error === "unavailable");
      yield* studio.connectionsChanged(scopeA.accountId);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("turns an app off for the run at work, and on again, in this thread only", () => {
    const { harness, toolsOf } = makeWorld();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const runId = yield* start("asking");
      const chatId = yield* chatOf(runId);
      const other = yield* chatOf(yield* start("other"));
      const tools = yield* toolsOf(runId);
      const { signal } = new AbortController();
      const response = tools?.call("linear_create", {}, signal);
      const approvalId = yield* openQuestion(runId);
      const off = yield* studio.setThreadConnection({
        chatId,
        connectionId: "linear",
        isOn: false,
      });
      assert.isTrue(off.ok && off.data?.connections[0]?.isOn === false);
      const answer = yield* Effect.promise(async () => response);
      assert.isTrue(answer?.ok === false && answer.error === "not_allowed");
      const closed = yield* closedQuestion(approvalId);
      assert.strictEqual(closed?.decisionNote, "off_in_thread");
      const late = yield* studio.decideApproval({ runId, approvalId, decision: "approved" });
      assert.isFalse(late.ok);
      const elsewhere = yield* studio.getThreadConnections({ chatId: other, projectId: null });
      assert.isTrue(elsewhere.ok && elsewhere.data.connections[0]?.isOn === true);
      const on = yield* studio.setThreadConnection({ chatId, connectionId: "linear", isOn: true });
      assert.isTrue(on.ok && on.data?.connections[0]?.isOn === true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("goes by the thread's own choice before what new threads start with", () => {
    const { harness, change } = makeWorld();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const chatId = yield* chatOf(yield* start("chosen"));
      yield* studio.setThreadConnection({ chatId, connectionId: "linear", isOn: true });
      yield* change({ isOnInNewThreads: false });
      const own = yield* studio.getThreadConnections({ chatId, projectId: null });
      assert.isTrue(own.ok && own.data.connections[0]?.isOn === true);
      const fresh = yield* studio.getThreadConnections({ chatId: null, projectId: null });
      assert.isTrue(fresh.ok && fresh.data.connections[0]?.isOn === false);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("shows an app that didn't answer last time as such, though agents may still try", () => {
    const { harness, outside, change, toolsOf } = makeWorld();
    outside.state.reply = () => answered("found");
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const runId = yield* start("silent");
      yield* change({ seenStatus: "unreachable" });
      const chatId = yield* chatOf(runId);
      const seen = yield* studio.getThreadConnections({ chatId, projectId: null });
      assert.isTrue(seen.ok && seen.data.connections[0]?.status === "unreachable");
      const tools = yield* toolsOf(runId);
      const found = yield* Effect.promise(async () =>
        tools?.call("linear_find", {}, new AbortController().signal),
      );
      assert.isTrue(found?.ok);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("says that a choice was saved though the apps can't be read after it", () => {
    const { harness } = makeWorld();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const chatId = yield* chatOf(yield* start("unread"));
      vi.spyOn(store, "listConnectionActivity").mockReturnValueOnce(
        Effect.fail(
          new StudioStoreIOError({ dbPath: "db", operation: "list", code: "SQLITE_BUSY" }),
        ),
      );
      const off = { chatId, connectionId: "linear", isOn: false };
      assert.deepStrictEqual(yield* studio.setThreadConnection(off), { ok: true, data: null });
      const seen = yield* studio.getThreadConnections({ chatId, projectId: null });
      assert.isTrue(seen.ok && seen.data.connections[0]?.isOn === false);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("shows an app that names no sign-in as signed out", () => {
    const { harness, change } = makeWorld();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const chatId = yield* chatOf(yield* start("nameless"));
      yield* change({ signInId: null });
      const seen = yield* studio.getThreadConnections({ chatId, projectId: null });
      assert.isTrue(seen.ok && seen.data.connections[0]?.status === "signed_out");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("says why an app can't be used, and refuses to turn it on there", () => {
    const { harness, outside } = makeWorld();
    outside.state.apps = [
      makeApp("linear", { workspaceIds: [scopeA.workspaceId] }),
      makeApp("notion", { workspaceIds: ["elsewhere"] }),
    ];
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const project = yield* store.createProject(scopeA, { name: "Checkout" });
      const elsewhere = yield* store.createProject(scopeA, { name: "Launch" });
      yield* store.setConnectionProjects(scopeA, "linear", [elsewhere.projectId]);
      const chat = yield* store.createChat(scopeA, {
        title: "Charges",
        projectId: project.projectId,
      });
      const { chatId } = chat;
      const read = studio.getThreadConnections({ chatId, projectId: null });
      const before = yield* read;
      assert.isTrue(
        before.ok &&
          before.data.connections[0]?.isOutsideProject === true &&
          before.data.connections[1]?.isOutsideWorkspace === true,
      );
      for (const connectionId of ["linear", "notion", "gone"]) {
        const on = yield* studio.setThreadConnection({ chatId, connectionId, isOn: true });
        assert.isFalse(on.ok);
      }
      const refused = yield* studio.addConnectionToProject({
        projectId: project.projectId,
        connectionId: "notion",
      });
      assert.isFalse(refused.ok);
      yield* studio.addConnectionToProject({
        projectId: project.projectId,
        connectionId: "linear",
      });
      const after = yield* read;
      assert.isTrue(after.ok && after.data.connections[0]?.isOutsideProject === false);
      assert.deepStrictEqual(yield* store.getConnectionProjects(scopeA, "linear"), [
        elsewhere.projectId,
        project.projectId,
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("keeps a thread inside another one to the apps of that one", () => {
    const { harness } = makeWorld();
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const runId = yield* start("lead");
      const inside = yield* store.createChat(scopeA, { title: "Helper", spawnedByRunId: runId });
      yield* studio.setThreadConnection({
        chatId: yield* chatOf(runId),
        connectionId: "linear",
        isOn: false,
      });
      const { chatId } = inside;
      const seen = yield* studio.getThreadConnections({ chatId, projectId: null });
      assert.isTrue(
        seen.ok && seen.data.connections[0]?.isOffAbove === true && !seen.data.connections[0].isOn,
      );
      const on = yield* studio.setThreadConnection({ chatId, connectionId: "linear", isOn: true });
      assert.isFalse(on.ok);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("asks in Full access until the person agreed, and only their own yes counts", () => {
    const { harness, outside, toolsOf } = makeWorld();
    outside.state.reply = () => answered("made");
    outside.state.apps = [
      makeApp("linear", { workspaceIds: [scopeA.workspaceId] }),
      makeApp("stripe", { workspaceIds: [scopeA.workspaceId], stillAsksInFullAccess: true }),
    ];
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      yield* studio.updateSettings({
        fullAccessMaySend: true,
        fullAccessMayEditSpaces: true,
        fullAccessMayEditPersonal: true,
      });
      const runId = yield* start("free", "full_access");
      const tools = yield* toolsOf(runId);
      const { signal } = new AbortController();
      const waiting = tools?.call("linear_create", {}, signal);
      void tools?.call("stripe_create", {}, signal).catch(() => undefined);
      const open = store.listApprovals(scopeA, { runId, pendingOnly: true });
      yield* waitForEffect(() => open.pipe(Effect.map(({ length }) => length === 2)));
      const agreed = yield* studio.letFullAccessUseApps({
        mayUseApps: true,
        expectedScope: scopeA,
      });
      assert.isTrue(agreed.ok && agreed.data.fullAccessMayUseApps === true);
      const answer = yield* Effect.promise(async () => waiting);
      assert.isTrue(answer?.ok);
      const again = yield* Effect.promise(async () =>
        tools?.call("linear_create", { title: "Two" }, signal),
      );
      assert.isTrue(again?.ok);
      yield* waitForEffect(() => open.pipe(Effect.map(({ length }) => length === 1)));
      const [left] = yield* open;
      assert.isTrue(left?.title.startsWith("stripe"));
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("asks again once the person took it back, also for a call that had not left yet", () => {
    const { harness, outside, between, toolsOf } = makeWorld();
    outside.state.reply = () => answered("made");
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const allow = (mayUseApps: boolean) =>
        studio.letFullAccessUseApps({ mayUseApps, expectedScope: scopeA });
      assert.isTrue((yield* allow(true)).ok);
      const runId = yield* start("free", "full_access");
      const tools = yield* toolsOf(runId);
      const { signal } = new AbortController();
      const call = (n: number) => tools?.call("linear_create", { n }, signal);
      assert.isTrue((yield* Effect.promise(async () => call(1)))?.ok);
      assert.strictEqual(outside.state.sent.length, 1);

      between.work = allow(false);
      const caught = call(2);
      const question = yield* openQuestion(runId);
      assert.strictEqual(outside.state.sent.length, 1);
      assert.isFalse((yield* store.getSettings(scopeA)).fullAccessMayUseApps);
      yield* studio.decideApproval({ runId, approvalId: question, decision: "approved" });
      assert.isTrue((yield* Effect.promise(async () => caught))?.ok);

      call(3)?.catch(() => undefined);
      yield* openQuestion(runId);
      assert.strictEqual(outside.state.sent.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("lets no call leave once a yes is taken back, though it was checked before", () => {
    const { harness, outside, between, saved, toolsOf } = makeWorld();
    outside.state.reply = () => answered("made");
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const allow = (mayUseApps: boolean) =>
        studio.letFullAccessUseApps({ mayUseApps, expectedScope: scopeA });
      yield* allow(true);
      const runId = yield* start("free", "full_access");
      const tools = yield* toolsOf(runId);
      const isChecked = yield* Deferred.make<void>();
      const mayLeave = yield* Deferred.make<void>();
      between.work = Deferred.succeed(isChecked, undefined).pipe(
        Effect.andThen(Deferred.await(mayLeave)),
      );
      tools?.call("linear_create", {}, new AbortController().signal).catch(() => undefined);
      yield* Deferred.await(isChecked);
      // Saved, and nothing else done yet: the call goes on right now, and comes to its end.
      const open = store.listApprovals(scopeA, { runId, pendingOnly: true });
      saved.work = Deferred.succeed(mayLeave, undefined).pipe(
        Effect.andThen(
          waitForEffect(() =>
            open.pipe(Effect.map(({ length }) => length + outside.state.sent.length === 1)),
          ),
        ),
        Effect.orDie,
      );
      assert.isTrue((yield* allow(false)).ok);
      assert.strictEqual(outside.state.sent.length, 0);
      assert.strictEqual((yield* open).length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("answers, and lets go of Studio, though the connections can't be read", () => {
    const { harness, keychain } = makeWorld(true, 50);
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const chatId = yield* chatOf(yield* start("waiting"));
      const { projectId } = yield* (yield* StudioStore).createProject(scopeA, { name: "Launch" });
      keychain.isStuck = true;
      const connectionId = "linear";
      const answers = yield* Effect.all([
        studio.getThreadConnections({ chatId, projectId: null }),
        studio.setThreadConnection({ chatId, connectionId, isOn: false }),
        studio.addConnectionToProject({ projectId, connectionId }),
      ]);
      assert.deepStrictEqual(
        answers.map((answer) => (answer.ok ? "ok" : answer.error)),
        ["internal_error", "internal_error", "internal_error"],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("goes on with other work while a consent waits for the connections", () => {
    const { harness, keychain, toolsOf } = makeWorld(true, 400);
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const runId = yield* start("free", "full_access");
      const tools = yield* toolsOf(runId);
      tools?.call("linear_create", {}, new AbortController().signal).catch(() => undefined);
      yield* openQuestion(runId);
      keychain.isStuck = true;
      let isAgreed = false;
      const agreeing = yield* studio
        .letFullAccessUseApps({
          mayUseApps: true,
          expectedScope: scopeA,
        })
        .pipe(
          Effect.tap(() => Effect.sync(() => (isAgreed = true))),
          Effect.forkChild,
        );
      const settings = store.getSettings(scopeA);
      yield* waitForEffect(() =>
        settings.pipe(Effect.map((now) => now.fullAccessMayUseApps === true)),
      );
      yield* Effect.sleep(50);
      const chat = yield* studio.createChat({ title: "Meanwhile" });
      assert.isTrue(chat.ok);
      assert.isFalse(isAgreed);
      assert.isTrue((yield* Fiber.join(agreeing)).ok);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("keeps why a question closed, as it was at that moment", () => {
    const { harness, toolsOf, change } = makeWorld();
    return Effect.gen(function* () {
      const runId = yield* start("closing");
      const tools = yield* toolsOf(runId);
      const leave = new AbortController();
      tools?.call("linear_create", { n: 1 }, leave.signal).catch(() => undefined);
      const left = yield* openQuestion(runId);
      leave.abort();
      assert.strictEqual((yield* closedQuestion(left))?.decisionNote, "stopped_waiting");
      const { signal } = new AbortController();
      for (const [n, more, note] of [
        [2, { status: "signed_out" }, "signed_out"],
        [3, null, "disconnected"],
      ] as const) {
        tools?.call("linear_create", { n }, signal).catch(() => undefined);
        const approvalId = yield* openQuestion(runId);
        yield* change(more);
        assert.strictEqual((yield* closedQuestion(approvalId))?.decisionNote, note);
        yield* change({ status: "ready" });
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("takes no malformed request from the window, nor one for another workspace", () => {
    const { harness } = makeWorld();
    return Effect.gen(function* () {
      const handlers = yield* makeStudioIpcHandlers;
      const thread = { chatId: "chat-1", connectionId: "linear", expectedScope: scopeA };
      const set = handlers[StudioIpcChannel.setStudioThreadConnection];
      const read = handlers[StudioIpcChannel.getStudioThreadConnections];
      const add = handlers[StudioIpcChannel.addStudioConnectionToProject];
      const allow = handlers[StudioIpcChannel.allowStudioConnectionTool];
      const goAhead = handlers[StudioIpcChannel.letStudioFullAccessUseApps];
      const refused = yield* Effect.all([
        set(undefined),
        set({ ...thread, isOn: "yes" }),
        set({ ...thread, chatId: "../chat", isOn: false }),
        read({ chatId: 7, projectId: null }),
        add({ projectId: "../other", connectionId: "linear" }),
        allow({ runId: "run-1" }),
        goAhead(null),
        goAhead({ expectedScope: scopeA }),
        goAhead({ mayUseApps: "yes", expectedScope: scopeA }),
        // Well formed, but the person has moved to another workspace meanwhile.
        set({ ...thread, isOn: false, expectedScope: scopeB }),
        read({ chatId: null, projectId: null, expectedScope: scopeB }),
        goAhead({ mayUseApps: true, expectedScope: scopeB }),
      ]);
      assert.deepStrictEqual(
        refused.map(({ ok }) => ok),
        refused.map(() => false),
      );
      const { fullAccessMayUseApps } = yield* (yield* StudioStore).getSettings(scopeA);
      assert.isNotTrue(fullAccessMayUseApps);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("lets no general save of the settings say whether Full access covers the apps", () => {
    const { harness } = makeWorld();
    return Effect.gen(function* () {
      const handlers = yield* makeStudioIpcHandlers;
      const settings = (yield* StudioStore).getSettings(scopeA);
      const update = (fullAccessMayUseApps: boolean) =>
        handlers[StudioIpcChannel.updateStudioSettings]({
          copyPrivateFiles: true,
          fullAccessMayUseApps,
          expectedScope: scopeA,
        });
      yield* update(true);
      assert.isFalse((yield* settings).fullAccessMayUseApps);
      const allow = handlers[StudioIpcChannel.letStudioFullAccessUseApps];
      assert.isTrue((yield* allow({ mayUseApps: true, expectedScope: scopeA })).ok);
      yield* update(false);
      assert.isTrue((yield* settings).fullAccessMayUseApps);
    }).pipe(Effect.provide(harness.layer));
  });
});
