import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { defaultRunnerLimits } from "@zeke/shared";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it, vi } from "vitest";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterTitleInput } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive } from "../src/runner/ProcessHost.ts";
import { writeExecutableNodeScript } from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeDirectRuntimeHarness,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

type QueryParams = Parameters<ClaudeQueryRunner>[0];

/** A title stream that never yields until its SDK abort controller fires. */
const hangingTitleStream = (params: QueryParams, onClose: () => void) => ({
  close: onClose,
  async *[Symbol.asyncIterator]() {
    const signal = params.options.abortController!.signal;
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    yield { type: "result", subtype: "success", result: "Too late" };
  },
});

/** Stops a real, SIGTERM-deaf title turn and answers its title once its whole group is gone. */
const stopRealTitle = async (stop: "abort" | "dispose"): Promise<string | null> => {
  const dir = makeTempDir("zeke-title-group-");
  const pidFile = path.join(dir, "group.pid");
  const binary = writeExecutableNodeScript(
    dir,
    "claude",
    `
    process.on("SIGTERM", () => {});
    const worker = require("node:child_process").spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    worker.stdout.once("data", () =>
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));
    setInterval(() => {}, 1000);
    `,
  );
  const adapter = makeClaudeCodeAdapter({
    discoveryDeps: { ...makeReadyClaudeDiscoveryDeps(), findBinary: () => binary },
  });
  const caller = new AbortController();
  const pending = adapter.generateTitle!({
    model: "claude-haiku-4-5",
    prompt: "Title this conversation.",
    abortSignal: caller.signal,
  });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0);
  const pgid = Number(readFileSync(pidFile, "utf8"));
  if (stop === "abort") {
    caller.abort("title_timeout");
  } else {
    adapter.dispose?.();
  }
  const title = await pending;
  await waitFor(() => !isProcessGroupAlive(pgid));
  return title;
};

describe("Claude Code generateTitle", () => {
  it("runs the title turn with no tools, settings, MCP servers, or saved session", async () => {
    const previousSecret = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "must-not-leak";
    try {
      let captured: QueryParams | undefined;
      const adapter = makeClaudeCodeAdapter({
        discoveryDeps: makeReadyClaudeDiscoveryDeps(),
        queryRunner: (params) => {
          captured = params;
          return (async function* () {
            yield { type: "result", subtype: "success", result: "Board revenue summary" };
          })();
        },
      });
      const title = await adapter.generateTitle!({
        model: "claude-haiku-4-5",
        prompt: "Title this conversation.",
        abortSignal: new AbortController().signal,
      });
      assert.strictEqual(title, "Board revenue summary");
      const options = captured!.options;
      assert.deepStrictEqual(options.tools, []);
      assert.deepStrictEqual(options.settingSources, []);
      assert.isTrue(options.strictMcpConfig);
      assert.deepStrictEqual(options.mcpServers, {});
      assert.isFalse(options.persistSession);
      assert.strictEqual(options.maxTurns, 1);
      assert.strictEqual(options.model, "claude-haiku-4-5");
      assert.isUndefined(options.env?.OPENAI_API_KEY);
      assert.isUndefined(options.env?.ELECTRON_RUN_AS_NODE);
      assert.strictEqual(options.env?.CLAUDE_CODE_ENTRYPOINT, "zeke-desktop");
      assert.isUndefined(options.resume);

      const decision: PermissionResult | null = await options.canUseTool!(
        "Bash",
        { command: "cat ~/.ssh/id_rsa" },
        { signal: new AbortController().signal, toolUseID: "tu-1", requestId: "req-1" },
      );
      assert.strictEqual(decision?.behavior, "deny");
    } finally {
      if (previousSecret === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousSecret;
      }
    }
  });

  it("aborts the SDK turn, closes the stream, and resolves null when the caller aborts", async () => {
    let sdkSignal: AbortSignal | undefined;
    let closed = 0;
    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: makeReadyClaudeDiscoveryDeps(),
      queryRunner: (params) => {
        sdkSignal = params.options.abortController!.signal;
        return hangingTitleStream(params, () => {
          closed += 1;
        });
      },
    });
    const caller = new AbortController();
    const pending = adapter.generateTitle!({
      model: "claude-haiku-4-5",
      prompt: "Title this conversation.",
      abortSignal: caller.signal,
    });
    await waitFor(() => sdkSignal !== undefined);
    caller.abort("title_timeout");
    assert.isTrue(sdkSignal!.aborted);
    // Closed on abort itself, not only once the stream returns.
    assert.strictEqual(closed, 1);
    assert.isNull(await pending);
    assert.strictEqual(closed, 1);
  });

  it("leaves no process behind when a real title turn is aborted or disposed", async () => {
    assert.deepStrictEqual(await Promise.all([stopRealTitle("abort"), stopRealTitle("dispose")]), [
      null,
      null,
    ]);
  });

  it("dispose() stops an in-flight title turn", async () => {
    let sdkSignal: AbortSignal | undefined;
    let closed = false;
    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: makeReadyClaudeDiscoveryDeps(),
      queryRunner: (params) => {
        sdkSignal = params.options.abortController!.signal;
        return hangingTitleStream(params, () => {
          closed = true;
        });
      },
    });
    const pending = adapter.generateTitle!({
      model: "claude-haiku-4-5",
      prompt: "Title this conversation.",
      abortSignal: new AbortController().signal,
    });
    await waitFor(() => sdkSignal !== undefined);
    adapter.dispose?.();
    assert.isTrue(sdkSignal!.aborted);
    assert.isTrue(closed);
    assert.isNull(await pending);
  });
});

const initialize = { _tag: "Initialize" as const, limits: defaultRunnerLimits };

const makeHangingTitleAdapter = () => {
  const signals: Array<AbortSignal> = [];
  let calls = 0;
  const adapter = makeFakeAdapter({
    generateTitle: (input: AdapterTitleInput) => {
      calls += 1;
      signals.push(input.abortSignal);
      return new Promise<string | null>((resolve) => {
        input.abortSignal.addEventListener("abort", () => resolve(null), { once: true });
      });
    },
  });
  return { adapter, signals, calls: () => calls };
};

const titleRequest = (probeId: string) => ({
  _tag: "GenerateTitle" as const,
  probeId,
  provider: "claude-code" as const,
  model: "claude-haiku-4-5",
  prompt: "Title this conversation.",
});

describe("RunnerRuntime GenerateTitle", () => {
  it("aborts in-flight titles and clears their timers on stop()", async () => {
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const fake = makeHangingTitleAdapter();
    const harness = makeDirectRuntimeHarness({ adapters: [fake.adapter] });
    harness.sendMain(initialize, 1);
    harness.sendMain(titleRequest("title-stop"), 2);
    await waitFor(() => fake.signals.length === 1);
    const timerIndex = setSpy.mock.calls.findIndex(([, ms]) => ms === 18_000);
    assert.isAtLeast(timerIndex, 0);
    const titleTimer: unknown = setSpy.mock.results[timerIndex]!.value;

    await harness.runtime.stop();
    assert.isTrue(fake.signals[0]!.aborted);
    assert.strictEqual(fake.signals[0]!.reason, "runner_stopped");
    assert.isTrue(clearSpy.mock.calls.some(([handle]) => handle === titleTimer));
  });

  it("aborts titles on Shutdown and answers null to titles that arrive after it", async () => {
    const fake = makeHangingTitleAdapter();
    const harness = makeDirectRuntimeHarness({ adapters: [fake.adapter] });
    harness.sendMain(initialize, 1);
    harness.sendMain(titleRequest("title-before"), 2);
    await waitFor(() => fake.signals.length === 1);

    harness.sendMain({ _tag: "Shutdown", reason: "app_shutdown", graceMillis: 200 }, 3);
    await waitFor(() =>
      harness.outbound.some((envelope) => envelope.payload["_tag"] === "ShutdownComplete"),
    );
    assert.isTrue(fake.signals[0]!.aborted);
    assert.strictEqual(fake.signals[0]!.reason, "runner_shutting_down");

    harness.sendMain(titleRequest("title-after"), 4);
    await waitFor(() =>
      harness.outbound.some(
        (envelope) =>
          envelope.payload["_tag"] === "TitleGenerated" &&
          envelope.payload.probeId === "title-after",
      ),
    );
    const after = harness.outbound.find(
      (envelope) =>
        envelope.payload["_tag"] === "TitleGenerated" && envelope.payload.probeId === "title-after",
    );
    assert.deepStrictEqual(after?.payload, {
      _tag: "TitleGenerated",
      probeId: "title-after",
      title: null,
    });
    assert.strictEqual(fake.calls(), 1);
    await harness.runtime.stop();
  });
});
