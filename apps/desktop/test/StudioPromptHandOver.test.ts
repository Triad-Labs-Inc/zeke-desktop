import type { StudioProvider } from "@zeke/shared";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  makeAntigravityRunInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
} from "./studioAntigravityTestHelpers.ts";
import { makeMockCodexRpcServer, makeReadyCodexDeps } from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

/**
 * Every harness says that a run started before its process, sign-in and
 * session are there, and says apart from it when the prompt leaves for the
 * agent: messages from other threads are sent again after a failure in between.
 */

afterEach(cleanupTempDirs);

type Log = Array<"started" | "handed over" | "agent got it">;
/** `failsSetup` breaks what comes after the run started and before its prompt. */
type MakeHarness = (log: Log, failsSetup: boolean) => HarnessAdapter;

const broken = (): never => {
  throw new Error("Its set-up failed.");
};

/** Speaks to the process as the SDK does: its own request first, then the prompt. */
const claude: MakeHarness = (log, failsSetup) =>
  makeClaudeCodeAdapter({
    discoveryDeps: makeReadyClaudeDiscoveryDeps(),
    queryRunner: ({ options }) =>
      (async function* () {
        if (failsSetup) broken();
        const child = options.spawnClaudeCodeProcess!({
          command: process.execPath,
          args: ["-e", "process.stdin.pipe(process.stdout)"],
          env: {},
          signal: new AbortController().signal,
        });
        let echoed = "";
        child.stdout.on("data", (chunk) => {
          echoed += String(chunk);
        });
        child.stdin.write('{"type":"control_request","request":{"subtype":"initialize"}}\n');
        await waitFor(() => echoed.includes("initialize"));
        expect(log).toEqual(["started"]);
        child.stdin.write('{"type":"user","message":{"role":"user","content":"Hi"}}\n');
        await waitFor(() => echoed.includes('"user"'));
        log.push("agent got it");
        child.kill("SIGKILL");
        yield { type: "result", subtype: "success", session_id: "session" };
      })(),
  });

const codex: MakeHarness = (log, failsSetup) =>
  makeCodexAdapter({
    discoveryDeps: makeReadyCodexDeps(),
    spawnServer: async () => {
      const server = makeMockCodexRpcServer((message, send) => {
        if (message.method === "thread/start") {
          send(
            failsSetup
              ? { jsonrpc: "2.0", id: message.id, error: { code: -1, message: "No thread" } }
              : { jsonrpc: "2.0", id: message.id, result: { thread: { id: "thread" } } },
          );
        } else if (message.method === "turn/start") {
          log.push("agent got it");
          send({ jsonrpc: "2.0", id: message.id, result: { turn: { id: "turn" } } });
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              threadId: "thread",
              turnId: "turn",
              turn: { id: "turn", status: "completed" },
            },
          });
        } else if (message.id !== undefined) {
          send({ jsonrpc: "2.0", id: message.id, result: {} });
        }
      });
      return { stdin: server.stdin, stdout: server.stdout, terminate: server.terminate };
    },
  });

const antigravity: MakeHarness = (log, failsSetup) =>
  makeAntigravityAdapter({
    discoveryDeps: makeReadyAntigravityDeps(),
    spawnAcp: async () => {
      const server = makeStandardMockAcpServer({
        onMethod: (message, send) => {
          if (!failsSetup || message.method !== "session/new") return false;
          send({ jsonrpc: "2.0", id: message.id, error: { code: -1, message: "No session" } });
          return true;
        },
        onPrompt: (message, send) => {
          log.push("agent got it");
          send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        },
      });
      return { stdin: server.stdin, stdout: server.stdout, terminate: server.terminate };
    },
  });

const openCode: MakeHarness = (log, failsSetup) =>
  makeOpenCodeAdapter({
    discoveryDeps: {
      findBinary: () => "/usr/local/bin/opencode",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({ exitCode: 0, stdout: "1.18.3\n", stderr: "", timedOut: false }),
    },
    probeV1Inventory: async () => ({
      models: [
        {
          id: "anthropic/claude-opus-4-6",
          label: "Claude Opus 4.6",
          description: null,
          supportsEffort: false,
        },
      ],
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
        const isPrompt = pathname.endsWith("/prompt_async");
        if (isPrompt) log.push("agent got it");
        // Refusing the prompt ends the test; the agent may have seen it all the same.
        const isRefused = isPrompt || (failsSetup && pathname === "/session");
        response.writeHead(isRefused ? 500 : 200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: "ses_1", healthy: true }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" ? address?.port : 0;
      return {
        baseUrl: `http://127.0.0.1:${port}`,
        password,
        terminate: async () => {
          server.closeAllConnections();
          server.close();
        },
      };
    },
  });

const harnesses: ReadonlyArray<readonly [string, StudioProvider, string, MakeHarness]> = [
  ["Claude Code", "claude-code", "claude-sonnet-4-6", claude],
  ["Codex", "codex", "gpt-6.3-astra", codex],
  ["Antigravity", "antigravity", "gemini-3.1-pro", antigravity],
  ["OpenCode 1", "opencode", "anthropic/claude-opus-4-6", openCode],
];

const runOn = async (
  provider: StudioProvider,
  model: string,
  log: Log,
  adapter: HarnessAdapter,
): Promise<string | undefined> => {
  let ended: string | undefined;
  const input = makeAntigravityRunInput({
    workDir: makeTempDir("zeke-hand-over-"),
    target: {
      providerInstanceId: `${provider}:default`,
      provider,
      model,
      options: { permissionMode: "supervised" },
    },
    onTerminal: ({ status }) => {
      ended = status;
    },
  });
  try {
    await (
      await adapter.startRun({
        ...input,
        emitter: {
          ...input.emitter,
          emitStarted: () => log.push("started"),
          emitPromptHandedOver: () => {
            // Saying it again changes nothing, so only the first counts.
            if (!log.includes("handed over")) log.push("handed over");
          },
        },
      })
    ).done;
  } finally {
    adapter.dispose?.();
  }
  return ended;
};

describe.each(harnesses)("%s", (_name, provider, model, makeAdapter) => {
  it("says the prompt is handed over right before its agent gets it", async () => {
    const log: Log = [];
    await runOn(provider, model, log, makeAdapter(log, false));
    expect(log).toEqual(["started", "handed over", "agent got it"]);
  });

  it("does not say so when its set-up fails", async () => {
    const log: Log = [];
    expect(await runOn(provider, model, log, makeAdapter(log, true))).toBe("failed");
    expect(log).toEqual(["started"]);
  });
});

it("Pi does not say so when its process does not start", async () => {
  const log: Log = [];
  const adapter = makePiAdapter({
    discoveryDeps: {
      findBinary: () => "/usr/local/bin/pi",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
    },
    probeInventory: async () => ({
      models: [{ id: "default", label: "Pi", description: null, supportsEffort: false }],
      rawModels: [],
      activeModelSlug: null,
      authenticated: true,
    }),
    spawnPi: async () => broken(),
  });
  expect(await runOn("pi", "default", log, adapter)).toBe("failed");
  expect(log).toEqual(["started"]);
});
