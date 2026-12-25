import { createServer } from "node:http";
import { afterEach, expect, it } from "vitest";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import {
  createOpenCodeStreamState,
  handleOpenCodeSseEvent,
} from "../src/runner/adapters/opencodeProtocol.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const model = "anthropic/claude-opus-4-6";

/** An OpenCode whose turn goes on until it is told to end it, which takes it a moment. */
const makeBusyOpenCode = (log: Array<string>) =>
  makeOpenCodeAdapter({
    discoveryDeps: {
      findBinary: () => "/usr/local/bin/opencode",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({ exitCode: 0, stdout: "1.16.2\n", stderr: "", timedOut: false }),
    },
    probeV1Inventory: async () => ({
      models: [{ id: model, label: "Opus", description: null, supportsEffort: false }],
      variantsByModel: new Map<string, ReadonlyArray<string>>(),
      connectedProviders: ["anthropic"],
      authenticated: true,
    }),
    spawnServer: async ({ password }) => {
      const server = createServer((request, response) => {
        const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
        if (pathname === "/event") {
          response.writeHead(200, { "Content-Type": "text/event-stream" }).write(": hi\n\n");
          return;
        }
        const answer = () => {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ id: "ses_1", healthy: true }));
        };
        if (pathname.endsWith("/abort")) {
          setTimeout(() => {
            log.push("command ended");
            answer();
          }, 60);
          return;
        }
        if (pathname.endsWith("/prompt_async")) log.push("at work");
        answer();
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      return {
        baseUrl: `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`,
        password,
        terminate: async () => {
          if (!log.includes("server ended")) log.push("server ended");
          server.closeAllConnections();
          server.close();
        },
      };
    },
  });

// The command an agent runs is in a process group of its own, which only OpenCode ends.
it.each(["Stop", "a quit"])(
  "%s lets OpenCode end its command before its server goes",
  async (by) => {
    const log: Array<string> = [];
    const adapter = makeBusyOpenCode(log);
    const abort = new AbortController();
    const input = makeAntigravityRunInput({
      workDir: makeTempDir("zeke-open-code-stop-"),
      target: {
        providerInstanceId: "opencode:default",
        provider: "opencode",
        model,
        options: { permissionMode: "full_access" },
      },
    });
    const handle = await adapter.startRun({ ...input, abortSignal: abort.signal });
    await waitFor(() => log.includes("at work"));
    abort.abort(by);
    // A quit also puts the adapter away, at the same moment.
    if (by === "a quit") adapter.dispose?.(1_000);
    else void handle.cancel("cancelled");
    await handle.done;
    expect(log).toEqual(["at work", "command ended", "server ended"]);
    adapter.dispose?.();
  },
);

it.each([
  [{ message: "Model is unavailable." }, "Model is unavailable."],
  [
    "TypeError: bad\n    at run (/$bunfs/root/chunk.js:1:2)\n    at next (/$bunfs/root/chunk.js:3:4)",
    "TypeError: bad",
  ],
  [
    {
      data: {
        message: "ProviderModelNotFoundError: \n    at <anonymous> (/$bunfs/root/chunk.js:1:2)",
      },
    },
    "OpenCode doesn't have this model. Pick another one.",
  ],
])("says what went wrong without OpenCode's stack trace", (error, words) => {
  const state = createOpenCodeStreamState("ses_1");
  handleOpenCodeSseEvent(
    makeAntigravityRunInput({ workDir: "/w" }).emitter,
    { type: "session.error", properties: { sessionID: "ses_1", error } },
    state,
  );
  expect(state.turnErrorMessage).toBe(words);
});
