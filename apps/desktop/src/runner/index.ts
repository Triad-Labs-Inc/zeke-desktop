import { Effect } from "effect";
import { makeRunner } from "./runner.ts";

const port = process.parentPort;
const receive = makeRunner((update) => port.postMessage(update));
port.on("message", ({ data }) => Effect.runSync(receive(data)));
Effect.runFork(Effect.logInfo("Runner started"));
