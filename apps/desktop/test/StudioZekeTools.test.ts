import { assert, describe, it } from "@effect/vitest";
import {
  defaultRunnerLimits,
  type RunnerToMainEnvelope,
  studioPermissionModes,
  studioProviders,
  type StudioScope,
  zekeCurrentThreadTool,
  zekeMaxToolArgumentsBytes,
  type ZekeToolResponse,
} from "@zeke/shared";
import { studioProviderPermissionModes } from "@zeke/shared/studioState";
import { Deferred, Effect } from "effect";
import { afterEach } from "vitest";
import type {
  VerifiedRunCaller,
  ZekeToolCaller,
  ZekeToolCallHandler,
} from "../src/main/studio/runnerSupervisorTypes.ts";
import { StudioStore, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  studioDocumentWorkflowInstructions,
  wrapPromptWithStudioInstructions,
  zekeToolInstructions,
} from "../src/main/studio/studioDispatch.ts";
import {
  dispatchZekeTools,
  makeStudioZekeTools,
  type ZekeToolCall,
} from "../src/main/studio/studioZekeTools.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeDirectRuntimeHarness,
  makeFaultStoreLayer,
  makeScriptedRunnerFactory,
  makeStartRunCommand,
  makeTempDir,
  startAndDispatchRun,
  waitFor,
  waitForEffect,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";
import { noQuestionTools, noSpaceTools, noStudioWorkspace } from "./studioStoreTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const tool = zekeCurrentThreadTool.name;
const startThread = () => Effect.die(new Error("unused"));
const stopThread = startThread;
const scope: StudioScope = { accountId: "account", workspaceId: "workspace" };

/** A harness whose whole turn is `work`. */
const workingAdapter = (
  work: (input: AdapterRunInput) => Promise<void>,
  provider: (typeof studioProviders)[number] = "claude-code",
): HarnessAdapter => ({
  ...makeFakeAdapter({ provider }),
  startRun: async (input) => {
    input.emitter.emitStarted();
    const done = work(input).then(() => input.emitter.emitTerminal({ status: "completed" }));
    return { cancel: async () => {}, done };
  },
});

const caller = (chatId: string, runId: string, isActive = true): ZekeToolCaller => ({
  scope,
  chatId,
  runId,
  isActive: () => isActive,
  deadlineAt: Date.now() + 30_000,
});
const errorOf = (answer: ZekeToolResponse) => (answer.ok ? "ok" : answer.error);

const request = (runId: string, requestId: string): RunnerToMainEnvelope["payload"] => ({
  _tag: "zeke_tool_request",
  requestId,
  runId,
  tool,
  arguments: {},
  deadlineAt: Date.now() + 30_000,
});

/** A supervisor with one active run, its answers, and the callers its handler saw. */
const withActiveRun = <E>(
  handler: ZekeToolCallHandler | undefined,
  body: (context: {
    readonly runId: string;
    readonly chatId: string;
    readonly scripted: ReturnType<typeof makeScriptedRunnerFactory>;
    readonly answers: ReadonlyMap<string, ZekeToolResponse>;
    readonly callers: ReadonlyArray<VerifiedRunCaller>;
    readonly forget: Effect.Effect<void>;
  }) => Effect.Effect<void, E>,
) => {
  const answers = new Map<string, ZekeToolResponse>();
  const callers: Array<VerifiedRunCaller> = [];
  const scripted = makeScriptedRunnerFactory({
    onMainEnvelope: ({ payload }, { emit, allocSeq }) => {
      if (payload["_tag"] === "zeke_tool_response") {
        answers.set(payload.requestId, payload.response);
      } else if (payload["_tag"] === "Shutdown") {
        emit(allocSeq(), { _tag: "ShutdownComplete" });
      }
    },
  });
  return withReadySupervisor(
    makeTempDir(),
    { spawnRunner: scripted.factory, forgetStopTimeoutMillis: 20 },
    ({ store, supervisor }) =>
      Effect.gen(function* () {
        supervisor.setZekeToolHandler?.(
          handler === undefined
            ? undefined
            : (from, name, args) => {
                callers.push(from);
                return handler(from, name, args);
              },
        );
        const workDir = makeTempDir();
        const { chatId } = yield* store.createChat(scope, { title: "Run", workDir });
        const { run } = yield* startAndDispatchRun({
          scope,
          chatId,
          clientRequestId: "request",
          prompt: "Hello",
          workDir,
        });
        const { runId } = run;
        const forget = supervisor.forgetRun(runId, "stopped");
        yield* body({ runId, chatId, scripted, answers, callers, forget });
      }),
  );
};
const until = (isSo: () => boolean) => Effect.promise(() => waitFor(isSo));
const ok: ZekeToolResponse = { ok: true, data: null };

/** The error `handler` leads a call to, if any. */
const answerFrom = (handler: ZekeToolCallHandler | undefined) =>
  Effect.gen(function* () {
    let error: string | undefined;
    yield* withActiveRun(handler, ({ runId, scripted, answers }) =>
      Effect.gen(function* () {
        scripted.emit(scripted.allocSeq(), request(runId, "call"));
        yield* until(() => answers.has("call"));
        const answer = answers.get("call");
        error = answer?.ok === false ? answer.error : undefined;
      }),
    );
    return error;
  });
const throws = () => {
  throw new Error("broken");
};

describe("zeke_current_thread", () => {
  it.effect("tells an agent of any harness which thread it is in, in every permission mode", () =>
    Effect.gen(function* () {
      const answers: Array<ZekeToolResponse> = [];
      const adapters = studioProviders.map((provider) =>
        workingAdapter(async (input) => {
          answers.push(await input.zekeTools!.execute(tool, {}));
        }, provider),
      );
      const harness = makeStudioHarness({ adapters: () => adapters });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const project = yield* studio.createProject({ name: "Launch" });
        assert.isTrue(project.ok);
        if (!project.ok) return;
        const { projectId } = project.data;
        const checks = studioProviders.flatMap((provider) =>
          studioProviderPermissionModes[provider].map((mode) => ({ provider, mode })),
        );
        assert.sameMembers(
          [...new Set(checks.map(({ mode }) => mode))],
          [...studioPermissionModes],
        );
        for (const [index, { provider, mode }] of checks.entries()) {
          const inProject = index % 2 === 0;
          const title = `Thread ${index}`;
          const chat = yield* studio.createChat({ title, ...(inProject ? { projectId } : {}) });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const { chatId } = chat.data;
          const target = makeBaseTarget(undefined, provider, "some-model");
          const started = yield* studio.startRun({
            chatId,
            clientRequestId: `request-${index}`,
            prompt: "Which thread is this?",
            target: { ...target, options: { ...target.options, permissionMode: mode } },
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (page) => page.ok && page.data.runs.every((run) => run.status === "completed"),
                ),
              ),
          );
          assert.deepStrictEqual(answers[index], {
            ok: true,
            data: {
              threadId: chatId,
              title,
              projectId: inProject ? projectId : null,
              projectName: inProject ? "Launch" : null,
              permissionMode: mode,
              model: "some-model",
            },
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("takes no word for who is calling, and refuses what it cannot take", () =>
    Effect.gen(function* () {
      const answers: Array<ZekeToolResponse> = [];
      const adapter = workingAdapter(async ({ zekeTools }) => {
        const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
          [tool, { threadId: "someone-else" }],
          ["zeke_made_up", {}],
          ["constructor", {}],
          [tool, { padding: "x".repeat(zekeMaxToolArgumentsBytes) }],
          [tool, { size: 1n }],
          [tool, {}],
        ];
        for (const [name, args] of calls) answers.push(await zekeTools!.execute(name, args));
      });
      const harness = makeStudioHarness({ adapters: () => [adapter] });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const chat = yield* studio.createChat({ title: "Asking" });
        assert.isTrue(chat.ok);
        if (!chat.ok) return;
        yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: "request",
          prompt: "Try them all",
          target: makeBaseTarget(),
        });
        yield* Effect.promise(() => waitFor(() => answers.length === 6));
      }).pipe(Effect.provide(harness.layer));
      assert.deepStrictEqual(
        answers.map((answer) => (answer.ok ? "ok" : answer.error)),
        ["invalid_payload", "not_found", "not_found", "limit_exceeded", "invalid_payload", "ok"],
      );
    }),
  );
});

describe("main's answers to the Zeke tools", () => {
  it.effect("check the size, the run and its workspace again before any handler runs", () =>
    Effect.gen(function* () {
      const store = yield* StudioStore;
      const workDir = makeTempDir();
      const chat = yield* store.createChat(scope, { title: "Here", workDir });
      const { run } = yield* store.startRun(scope, {
        chatId: chat.chatId,
        clientRequestId: "request",
        prompt: "Hello",
        target: makeBaseTarget(),
      });
      const call = makeStudioZekeTools({
        workspace: noStudioWorkspace,
        store,
        startThread,
        stopThread,
        ...noSpaceTools(),
        questions: noQuestionTools,
        sendMessage: noQuestionTools.askUser,
        sendChannelMessage: noQuestionTools.askUser,
        isScopeOpen: () => true,
      });
      const here = caller(chat.chatId, run.runId);
      assert.strictEqual(errorOf(yield* call(here, tool, {})), "ok");

      const padding = "x".repeat(zekeMaxToolArgumentsBytes);
      assert.strictEqual(errorOf(yield* call(here, tool, { padding })), "limit_exceeded");
      const ended = caller(chat.chatId, run.runId, false);
      assert.strictEqual(errorOf(yield* call(ended, tool, {})), "not_found");
      const elsewhere = { ...here, scope: { ...scope, workspaceId: "another" } };
      assert.strictEqual(errorOf(yield* call(elsewhere, tool, {})), "not_found");
      const closed = makeStudioZekeTools({
        workspace: noStudioWorkspace,
        store,
        startThread,
        stopThread,
        ...noSpaceTools(),
        questions: noQuestionTools,
        sendMessage: noQuestionTools.askUser,
        sendChannelMessage: noQuestionTools.askUser,
        isScopeOpen: () => false,
      });
      assert.strictEqual(errorOf(yield* closed(here, tool, {})), "not_found");
    }).pipe(Effect.provide(StudioStore.layer({ storageRoot: makeTempDir() }))),
  );

  it.effect("give a handler one key for every try of a call, and a deadline to act by", () =>
    Effect.gen(function* () {
      const calls: Array<ZekeToolCall> = [];
      const note = (call: ZekeToolCall) =>
        Effect.sync((): ZekeToolResponse => {
          calls.push(call);
          return { ok: true, data: null };
        });
      const call = dispatchZekeTools({ zeke_a: note, zeke_b: note }, () => true);
      const keyOf = (from: ZekeToolCaller, name: string, args: Record<string, unknown>) =>
        call(from, name, args).pipe(Effect.map(() => calls.at(-1)?.callKey));

      const here = caller("chat", "run");
      const key = yield* keyOf(here, "zeke_a", { to: "x", body: { one: 1, two: 2 } });
      const again = yield* keyOf(here, "zeke_a", { body: { two: 2, one: 1 }, to: "x" });
      assert.strictEqual(again, key);
      const others = [
        yield* keyOf(here, "zeke_b", { to: "x", body: { one: 1, two: 2 } }),
        yield* keyOf(here, "zeke_a", { to: "y", body: { one: 1, two: 2 } }),
        yield* keyOf(caller("chat", "next-run"), "zeke_a", { to: "x", body: { one: 1, two: 2 } }),
      ];
      assert.strictEqual(new Set([key, ...others]).size, 4);

      assert.isTrue(calls.at(-1)?.canStillAct());
      let isActive = true;
      const soon = { ...here, isActive: () => isActive, deadlineAt: Date.now() + 40 };
      yield* call(soon, "zeke_a", {});
      const { canStillAct } = calls.at(-1)!;
      assert.isTrue(canStillAct());
      yield* until(() => !canStillAct());
      assert.isAtLeast(Date.now(), soon.deadlineAt);
      yield* call({ ...soon, deadlineAt: Date.now() + 30_000 }, "zeke_a", {});
      isActive = false;
      assert.isFalse(calls.at(-1)?.canStillAct());

      const ran = calls.length;
      const late = yield* call({ ...here, deadlineAt: Date.now() - 1 }, "zeke_a", {});
      assert.strictEqual(errorOf(late), "storage_error");
      assert.strictEqual(calls.length, ran);
    }),
  );

  it.effect("say so when the store fails, and give no path away", () => {
    const root = makeTempDir();
    const failing = makeFaultStoreLayer(root, () => ({
      getChat: () =>
        Effect.fail(
          new StudioStoreIOError({ dbPath: root, operation: "get_chat", code: "SQLITE_BUSY" }),
        ),
    }));
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      const call = makeStudioZekeTools({
        workspace: noStudioWorkspace,
        store,
        startThread,
        stopThread,
        ...noSpaceTools(),
        questions: noQuestionTools,
        sendMessage: noQuestionTools.askUser,
        sendChannelMessage: noQuestionTools.askUser,
        isScopeOpen: () => true,
      });
      const answer = yield* call(caller("chat", "run"), tool, {});
      assert.strictEqual(errorOf(answer), "storage_error");
      assert.notInclude(JSON.stringify(answer), root);
    }).pipe(Effect.provide(failing));
  });
});

describe("the way from a run to main", () => {
  it.effect("names the caller from main's own record, and refuses any other run", () =>
    withActiveRun(
      () => Effect.succeed(ok),
      ({ runId, chatId, scripted, answers, callers, forget }) =>
        Effect.gen(function* () {
          scripted.emit(scripted.allocSeq(), request("no-such-run", "stranger"));
          scripted.emit(scripted.allocSeq(), request(runId, "mine"));
          yield* until(() => answers.size === 2);
          assert.deepStrictEqual(answers.get("mine"), ok);
          assert.deepInclude(answers.get("stranger"), { ok: false, error: "not_found" });
          assert.strictEqual(callers.length, 1);
          assert.deepInclude(callers[0], { scope, chatId, runId });
          assert.isTrue(callers[0]?.isActive());

          yield* forget;
          assert.isFalse(callers[0]?.isActive());
          scripted.emit(scripted.allocSeq(), request(runId, "late"));
          yield* until(() => answers.has("late"));
          assert.deepInclude(answers.get("late"), { ok: false, error: "not_found" });
          assert.strictEqual(callers.length, 1);
        }),
    ),
  );

  it.effect("never answers a call from another epoch", () =>
    withActiveRun(
      () => Effect.succeed(ok),
      ({ runId, scripted, answers, callers }) =>
        Effect.gen(function* () {
          scripted.emit(scripted.allocSeq(), request(runId, "older"), scripted.getEpoch() - 1);
          scripted.emit(scripted.allocSeq(), request(runId, "newer"), scripted.getEpoch() + 1);
          scripted.emit(scripted.allocSeq(), request(runId, "now"));
          yield* until(() => answers.has("now"));
          assert.deepStrictEqual([...answers.keys()], ["now"]);
          assert.strictEqual(callers.length, 1);
        }),
    ),
  );

  it.effect("holds a run to eight calls at once, and answers again after", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<ZekeToolResponse>();
      yield* withActiveRun(
        () => Deferred.await(release),
        ({ runId, scripted, answers, callers }) =>
          Effect.gen(function* () {
            for (let call = 0; call < 9; call += 1) {
              scripted.emit(scripted.allocSeq(), request(runId, `call-${call}`));
            }
            yield* until(() => answers.size === 1);
            assert.deepInclude(answers.get("call-8"), { ok: false, error: "limit_exceeded" });
            assert.strictEqual(callers.length, 8);
            yield* Deferred.succeed(release, ok);
            yield* until(() => answers.size === 9);
            scripted.emit(scripted.allocSeq(), request(runId, "after"));
            yield* until(() => answers.has("after"));
            assert.deepStrictEqual(answers.get("after"), ok);
          }),
      );
    }),
  );

  it.effect("answers when a handler breaks, or there is none", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* answerFrom(() => Effect.die(new Error("broken"))),
        "outcome_unknown",
      );
      assert.strictEqual(yield* answerFrom(throws), "outcome_unknown");
      assert.strictEqual(yield* answerFrom(undefined), "not_found");
    }),
  );

  it("tells an agent that waited too long that the call may have gone through", async () => {
    let answer: ZekeToolResponse | undefined;
    const { outbound, sendMain, runtime } = makeDirectRuntimeHarness({
      mainCallTimeoutMillis: 20,
      adapters: [
        workingAdapter(async ({ zekeTools }) => {
          answer = await zekeTools!.execute(tool, {});
        }),
      ],
    });
    try {
      const before = Date.now();
      sendMain({ _tag: "Initialize", limits: defaultRunnerLimits }, 1);
      sendMain(makeStartRunCommand("run", "chat", makeTempDir()), 2);
      await waitFor(() => answer !== undefined);
      assert.deepInclude(answer, { ok: false, error: "outcome_unknown" });
      const [sent] = outbound.flatMap(({ payload }) =>
        payload["_tag"] === "zeke_tool_request" ? [payload] : [],
      );
      assert.isAtLeast(sent!.deadlineAt, before + 20);
      assert.isAtMost(sent!.deadlineAt, Date.now());
    } finally {
      await runtime.stop();
    }
  });

  it("lets go of a call when its run is cancelled, whatever main says later", async () => {
    let outcome: string | undefined;
    const { outbound, sendMain, runtime } = makeDirectRuntimeHarness({
      cancelSettleTimeoutMillis: 20,
      adapters: [
        workingAdapter(async ({ zekeTools }) => {
          outcome = await zekeTools!.execute(tool, {}).then(
            () => "answered",
            (error: unknown) => (error instanceof Error ? error.message : "failed"),
          );
        }),
      ],
    });
    try {
      sendMain({ _tag: "Initialize", limits: defaultRunnerLimits }, 1);
      sendMain(makeStartRunCommand("run", "chat", makeTempDir()), 2);
      const sent = () =>
        outbound.flatMap(({ payload }) =>
          payload["_tag"] === "zeke_tool_request" ? [payload] : [],
        )[0];
      await waitFor(() => sent() !== undefined);
      sendMain({ _tag: "CancelRun", runId: "run", reason: "stopped" }, 3);
      await waitFor(() => outcome !== undefined);
      assert.strictEqual(outcome, "run_cancelled");
      const requestId = sent()!.requestId;
      const late = { _tag: "zeke_tool_response", requestId, runId: "run", response: ok } as const;
      sendMain(late, 4);
      await waitFor(() => outbound.some(({ payload }) => payload["_tag"] === "RunTerminal"));
      assert.strictEqual(outcome, "run_cancelled");
    } finally {
      await runtime.stop();
    }
  });
});

describe("what a new session is told about the Zeke tools", () => {
  it("is a short block of its own, after the document guidance", () => {
    assert.isBelow(zekeToolInstructions.length, 2_200);
    assert.include(zekeToolInstructions, `\`${tool}\``);
    assert.notInclude(studioDocumentWorkflowInstructions, "zeke_");
    assert.strictEqual(
      wrapPromptWithStudioInstructions("Hello"),
      [studioDocumentWorkflowInstructions, zekeToolInstructions, "Hello"].join("\n\n"),
    );
  });
});
