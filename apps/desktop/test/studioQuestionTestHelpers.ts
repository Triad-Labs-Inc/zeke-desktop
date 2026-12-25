import type { StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";

/** Every agent of a test, played by the test: it calls their tools and says when their turn ends. */
export const makeAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  /** Runs that never got as far as an agent. */
  const refused: Array<AdapterRunInput> = [];
  const control = { refuse: false };
  const adapterFor = (provider: StudioProvider): HarnessAdapter => ({
    ...makeFakeAdapter({ provider, generateTitle: null }),
    startRun: async (input) => {
      input.emitter.emitStarted();
      if (control.refuse) {
        // As a harness whose sign-in fails: nobody got the prompt.
        refused.push(input);
        input.emitter.emitTerminal({ status: "failed", errorCode: "x", errorMessage: "Sign in." });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      inputs.push(input);
      input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
        endings.set(input.runId, () => {
          input.emitter.emitTextDelta("Done");
          input.emitter.emitTerminal({ status: "completed" });
          resolve();
        });
      });
      return {
        cancel: async () => {
          input.emitter.emitTerminal({ status: "cancelled" });
        },
        done,
      };
    },
  });
  return {
    adapters: [adapterFor("claude-code"), adapterFor("antigravity")],
    inputs,
    refused,
    control,
    call: (index: number, tool: string, args: Record<string, unknown>) =>
      Effect.promise(() => inputs[index]!.zekeTools!.execute(tool, args)),
    finish: (index: number) => endings.get(inputs[index]!.runId)?.(),
  };
};
export type Agent = ReturnType<typeof makeAgent>;
