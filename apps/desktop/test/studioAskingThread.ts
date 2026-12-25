import { Effect, ManagedRuntime } from "effect";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { savedStudioQuestion } from "@zeke/shared/studioQuestions";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import type { AskingThreadModule } from "./studioAskingThreadTypes.ts";
import { makeHeldAgent } from "./studioHeldAgent.ts";
import { cleanupTempDirs, makeBaseTarget, waitFor } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/** A thread whose run asks with files it just made, over all of main, for a window test to answer. */
export const openAskingThread: AskingThreadModule["openAskingThread"] = async () => {
  const agent = makeHeldAgent();
  const harness = makeStudioHarness({
    adapters: () => [agent.adapter],
    mailboxDelays: { wakeMillis: 20, retryMillis: [20] },
  });
  const runtime = ManagedRuntime.make(harness.layer);
  const handlers = await runtime.runPromise(makeStudioIpcHandlers);
  return {
    ask: async (files, layout) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const target = makeBaseTarget();
          const { chatId } = yield* store.createChat(scopeA, { title: "Layouts" });
          yield* (yield* Studio).startRun({
            chatId,
            clientRequestId: "request",
            prompt: "Make two layouts",
            target,
          });
        }),
      );
      await waitFor(() => agent.inputs.length === 1);
      const { workDir, zekeTools } = agent.inputs[0]!;
      for (const [name, bytes] of Object.entries(files)) {
        writeFileSync(path.join(workDir, name), bytes);
      }
      const asked = await zekeTools!.execute("zeke_ask_user", { layout });
      if (!asked.ok) throw new Error(asked.message);
      agent.finish(0);
      const [question] = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* (yield* StudioStore).listOpenQuestionsForPerson(scopeA);
        }),
      );
      return { questionId: question!.id, saved: savedStudioQuestion(question!) };
    },
    // Copied both ways, as Electron does between the window and main.
    read: async (request) =>
      structuredClone(
        await runtime.runPromise(
          handlers[StudioIpcChannel.readStudioLibraryFilePreview](structuredClone(request)),
        ),
      ),
    answer: async (questionId, answers) => {
      const answered = await runtime.runPromise(
        handlers[StudioIpcChannel.answerStudioQuestion](
          structuredClone({ questionId, reply: { kind: "answers", answers } }),
        ),
      );
      return answered.ok;
    },
    nextPrompt: async () => {
      await waitFor(() => agent.inputs.length === 2);
      return agent.inputs[1]!.prompt;
    },
    close: async () => {
      await runtime.dispose();
      cleanupTempDirs();
    },
  };
};
