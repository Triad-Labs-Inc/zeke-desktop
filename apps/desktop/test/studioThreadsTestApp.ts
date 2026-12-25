import type { StudioThreadStatus, ZekeToolResponse } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeBaseTarget, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/**
 * Threads inside threads through the whole of Main, with a real store. Every
 * run is held until the test ends it.
 */

export const makeAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, (status: "completed" | "failed", words: string) => void>();
  /** What a stopped run waits for before it ends. */
  const control: { cancelling: Promise<void> | undefined } = { cancelling: undefined };
  const fake = makeFakeAdapter({ provider: "claude-code", generateTitle: null });
  const adapter: HarnessAdapter = {
    ...fake,
    // One that may work in a repository its parent has nothing to do with (`readOnlyAgents.ts`).
    probeCapability: async () => ({ ...(await fake.probeCapability()), version: "2.1.358" }),
    startRun: async (input) => {
      inputs.push(input);
      input.emitter.emitStarted();
      input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
        endings.set(input.runId, (status, words) => {
          input.emitter.emitTextDelta(words);
          input.emitter.emitTerminal({ status, errorCode: null, errorMessage: "Secret detail" });
          resolve();
        });
      });
      return {
        cancel: async () => {
          await control.cancelling;
          input.emitter.emitTerminal({ status: "cancelled" });
        },
        done,
      };
    },
  };
  const inputOf = (chatId: string) => inputs.findLast((input) => input.chatId === chatId);
  const end = (status: "completed" | "failed") => (chatId: string, words: string) =>
    endings.get(inputOf(chatId)?.runId ?? "")?.(status, words);
  return {
    adapters: [adapter],
    control,
    inputs,
    inputOf,
    promptOf: (chatId: string) => inputOf(chatId)?.prompt ?? "",
    runsOf: (chatId: string) => inputs.filter((input) => input.chatId === chatId).length,
    finish: end("completed"),
    fail: end("failed"),
  };
};
export type Agent = ReturnType<typeof makeAgent>;
export type App = Studio | StudioStore | RunnerSupervisor;

export const withApp = <A, E>(
  agent: Agent,
  work: Effect.Effect<A, E, App>,
  options?: Parameters<typeof makeStudioHarness>[0],
) =>
  Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    yield* (yield* Studio).getCapabilities(true);
    return yield* work;
  }).pipe(
    Effect.provide(
      makeStudioHarness({
        adapters: () => agent.adapters,
        mailboxDelays: { wakeMillis: 20, retryMillis: [20, 20] },
        ...options,
      }).layer,
    ),
  );
export const makeDirs = () => ({
  storageRoot: makeTempDir("zeke-stop-db-"),
  studioRoot: makeTempDir("zeke-stop-root-"),
});
export const pause = (millis: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));
/** Longer than any wake takes, for what must not happen. */
export const settle = pause(150);

export const waitForRun = (agent: Agent, chatId: string, count = 1) =>
  waitForEffect(() => Effect.sync(() => agent.runsOf(chatId) >= count), 15_000);

export const say = (agent: Agent, chatId: string, prompt = "Go") =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const before = agent.runsOf(chatId);
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: `say-${chatId}-${agent.inputs.length}`,
      prompt,
      target: makeBaseTarget(),
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    yield* waitForRun(agent, chatId, before + 1);
    return started.data.run.runId;
  });

export const makeMain = (
  agent: Agent,
  place?: { readonly projectId: string; readonly codebaseId: string },
  prompt?: string,
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ title: "Main", ...place });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    yield* say(agent, chat.data.chatId, prompt);
    return chat.data.chatId;
  });

export const callTool = (
  agent: Agent,
  chatId: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
) => Effect.promise(() => agent.inputOf(chatId)!.zekeTools!.execute(tool, args));
export const Started = Schema.Struct({ threadId: Schema.String });
export const idOf = (answer: ZekeToolResponse) =>
  Schema.decodeUnknownSync(Started)(answer.ok ? answer.data : answer).threadId;
/** A thread the agent at work in `chatId` starts, at work once this ends. */
export const startIn = (
  agent: Agent,
  chatId: string,
  title: string,
  args: Readonly<Record<string, unknown>> = {},
) =>
  Effect.gen(function* () {
    const id = idOf(
      yield* callTool(agent, chatId, "zeke_start_thread", {
        title,
        brief: `Do ${title}.`,
        ...args,
      }),
    );
    yield* waitForRun(agent, id);
    return id;
  });

export const statusOf = (chatId: string) =>
  Effect.gen(function* () {
    return (yield* (yield* StudioStore).describeThreads(scopeA, [chatId])).get(chatId)?.status;
  });
export const waitForStatus = (chatId: string, status: StudioThreadStatus) =>
  waitForEffect(() => statusOf(chatId).pipe(Effect.map((now) => now === status)));
export const openIn = (chatId: string) =>
  Effect.gen(function* () {
    const counts = yield* (yield* StudioStore).countThreadsInside(scopeA, [chatId]);
    return counts.get(chatId)?.open;
  });
export const stop = (chatId: string) =>
  Effect.gen(function* () {
    const stopped = yield* (yield* Studio).stopThread({ chatId });
    if (!stopped.ok) return yield* Effect.die(new Error(stopped.message));
    return stopped.data;
  });

/** Main at work, with `outer` inside it and `inner` inside that, all at work. */
export const makeThree = (agent: Agent) =>
  Effect.gen(function* () {
    const main = yield* makeMain(agent);
    const outer = yield* startIn(agent, main, "Outer");
    const inner = yield* startIn(agent, outer, "Inner");
    return { main, outer, inner };
  });
