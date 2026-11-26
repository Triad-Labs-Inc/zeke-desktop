import { Effect } from "effect";

// The runner will start, watch and stop agent tasks. For now it only starts.
Effect.runFork(Effect.logInfo("Runner started"));
