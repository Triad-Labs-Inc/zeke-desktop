import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";

/** An agent the test plays: it calls the run's tools, and says when the turn ends. */
export const makeHeldAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  const refusals = new Map<string, () => void>();
  /** With `holdsPrompt`, a run starts and its agent gets nothing until the test says how it goes on. */
  const control = { holdsPrompt: false };
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter({ provider: "claude-code", generateTitle: null }),
    startRun: async (input) => {
      inputs.push(input);
      input.emitter.emitStarted();
      if (!control.holdsPrompt) input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
        refusals.set(input.runId, () => {
          input.emitter.emitTerminal({ status: "failed", errorCode: "x", errorMessage: "No." });
          resolve();
        });
        endings.set(input.runId, () => {
          input.emitter.emitTextDelta("Done");
          input.emitter.emitTerminal({ status: "completed" });
          resolve();
        });
      });
      return {
        cancel: async () => input.emitter.emitTerminal({ status: "cancelled" }),
        done,
      };
    },
  };
  return {
    adapter,
    inputs,
    control,
    /** Fails a run whose prompt is held: its agent never got it. */
    refuse: (index: number) => refusals.get(inputs[index]!.runId)?.(),
    finish: (index: number) => endings.get(inputs[index]!.runId)?.(),
  };
};
