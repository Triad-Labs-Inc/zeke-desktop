import { Effect, ManagedRuntime } from "effect";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import type { StudioMainForTestsModule } from "./studioQuestionMainTypes.ts";
import { makeAgent } from "./studioQuestionTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

export const openStudioMain: StudioMainForTestsModule["openStudioMain"] = async () => {
  const agent = makeAgent();
  let isDiskFull = false;
  const harness = makeStudioHarness({
    adapters: () => agent.adapters,
    mailboxDelays: { wakeMillis: 40, retryMillis: [40, 40] },
    wrapStore: (real) => ({
      answerQuestionAsPerson: (scope, input) =>
        isDiskFull
          ? Effect.fail(new StudioStoreIOError({ dbPath: "studio.db", operation: "answer" }))
          : real.answerQuestionAsPerson(scope, input),
    }),
  });
  const runtime = ManagedRuntime.make(harness.layer);
  const { studio, store } = await runtime.runPromise(
    Effect.gen(function* () {
      yield* (yield* RunnerSupervisor).waitUntilReady();
      return { studio: yield* Studio, store: yield* StudioStore };
    }),
  );
  const run = <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect);
  const waitForTurns = (count: number) =>
    waitForEffect(() => Effect.sync(() => agent.inputs.length >= count));
  const lastTurn = () => agent.inputs.length - 1;

  return {
    api: {
      getStudioSnapshot: () => run(studio.getSnapshot),
      getStudioChatPage: (chatId) => run(studio.getChatPage(chatId)),
      answerStudioQuestion: (request) => run(studio.answerQuestion(request)),
    },
    changed: harness.changed,
    makeChat: (title, parentChatId) =>
      run(
        Effect.gen(function* () {
          const lastTarget = makeBaseTarget();
          return parentChatId === undefined
            ? (yield* store.createChat(scopeA, { title, titleSource: "user", lastTarget })).chatId
            : (yield* store.createChildChat(scopeA, { parentChatId, title, lastTarget })).chat
                .chatId;
        }),
      ),
    show: (chatId) => run(studio.setVisibleChat(chatId).pipe(Effect.asVoid)),
    say: (chatId, prompt) =>
      run(
        Effect.gen(function* () {
          const turns = agent.inputs.length;
          const started = yield* studio.startRun({
            chatId,
            clientRequestId: `req-${prompt}`,
            prompt,
            target: makeBaseTarget(),
          });
          if (!started.ok) return yield* Effect.die(new Error(started.message));
          yield* waitForTurns(turns + 1);
          return started.data.run.runId;
        }),
      ),
    stop: (runId) => run(studio.cancelRun({ runId }).pipe(Effect.asVoid)),
    runOnlyOneAtOnce: () =>
      run(studio.updateSettings({ maxRunningThreads: 1 }).pipe(Effect.asVoid)),
    runOf: (chatId, place) =>
      run(
        Effect.gen(function* () {
          yield* waitForEffect(() =>
            store.listRuns(scopeA, chatId).pipe(Effect.map((runs) => runs.length > place)),
          );
          return (yield* store.listRuns(scopeA, chatId))[place]!.runId;
        }),
      ),
    call: (tool, args) => run(agent.call(lastTurn(), tool, args)),
    promptOfTurn: (count) =>
      run(waitForTurns(count).pipe(Effect.map(() => agent.inputs[count - 1]!.prompt))),
    finish: (chatId) =>
      run(
        Effect.gen(function* () {
          const { runId } = agent.inputs[lastTurn()]!;
          agent.finish(lastTurn());
          yield* waitForEffect(() =>
            store
              .listRuns(scopeA, chatId)
              .pipe(
                Effect.map((runs) =>
                  runs.some((each) => each.runId === runId && each.status === "completed"),
                ),
              ),
          );
        }),
      ),
    setDiskFull: (isFull) => {
      isDiskFull = isFull;
    },
    close: async () => {
      await runtime.dispose();
      cleanupTempDirs();
    },
  };
};
