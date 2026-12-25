import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";

/** An agent the test plays: it calls the run's tools, and says when the turn ends. */
export const makeHeldAgent = () => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter({ provider: "claude-code", generateTitle: null }),
    startRun: async (input) => {
      inputs.push(input);
      input.emitter.emitStarted();
      input.emitter.emitPromptHandedOver();
      const done = new Promise<void>((resolve) => {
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
    finish: (index: number) => endings.get(inputs[index]!.runId)?.(),
  };
};
