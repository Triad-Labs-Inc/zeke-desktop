import { it as effectIt } from "@effect/vitest";
import {
  defaultRunnerLimits,
  type ProviderSetupStep,
  type RunnerProviderCapability,
} from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it, vi } from "vitest";
import {
  installAntigravityCli,
  signInToAntigravity,
} from "../src/runner/adapters/antigravitySetup.ts";
import { antigravityColdStartGraceMillis } from "../src/runner/adapters/antigravityProtocol.ts";
import type { CliExecResult } from "../src/runner/adapters/cliDiscovery.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import { antigravityInstallCommand } from "../src/studio/providerSetup.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { agyExecOk, writeExecutableNodeScript } from "./studioAntigravityTestHelpers.ts";
import {
  makeDirectRuntimeHarness,
  makeScriptedRunnerFactory,
  passTimeOnce,
  timersToPass,
  waitFor,
  waitForEffect,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";

const dirs: Array<string> = [];
const makeDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-agy-setup-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Status = RunnerProviderCapability["status"];

const cap = (
  status: Status,
  binaryPath: string | null = "/x/agy",
  version: string | null = "1.0.0",
): RunnerProviderCapability => ({
  provider: "antigravity",
  status,
  binaryPath: status === "not_installed" ? null : binaryPath,
  version,
  minimumVersion: "1.5.1",
  configDir: null,
  models: [],
  authCommand: null,
  installCommand: null,
  detail: null,
});

/** Answers each probe with the next status, repeating the last. */
const probes = (statuses: ReadonlyArray<Status>, binaryPath?: string) => {
  let index = 0;
  return async () => cap(statuses[Math.min(index++, statuses.length - 1)] ?? "ready", binaryPath);
};

const install = async (
  statuses: ReadonlyArray<Status>,
  result: CliExecResult,
  controller = new AbortController(),
) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const answer = await installAntigravityCli(
    {
      probe: probes(statuses),
      tracker: createProbeTracker(),
      configDir: null,
      discoveryDeps: {
        resolvedPath: () => "/usr/bin",
        execProbe: async (binary, args) => {
          calls.push([binary, ...args]);
          return result;
        },
      },
    },
    controller.signal,
  );
  return { answer, calls };
};

const fakeAgy = (authenticate: string, authMethods = '[{ id: "oauth-personal" }]') =>
  writeExecutableNodeScript(
    makeDir(),
    "agy",
    `const rl = require("node:readline").createInterface({ input: process.stdin });
     const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
     rl.on("line", (line) => {
       const msg = JSON.parse(line);
       if (msg.method === "initialize") send({ id: msg.id, result: { authMethods: ${authMethods} } });
       if (msg.method === "authenticate" && msg.params.methodId === "oauth-personal") { ${authenticate} }
     });`,
  );

const signIn = (
  binaryPath: string,
  options?: { readonly after?: Status; readonly signal?: AbortSignal; readonly timeout?: number },
) =>
  signInToAntigravity(
    {
      probe: probes(["signed_out", options?.after ?? "ready"], binaryPath),
      tracker: createProbeTracker(),
      configDir: null,
      discoveryDeps: { resolvedPath: () => process.env.PATH ?? "/usr/bin" },
      ...(options?.timeout !== undefined ? { signInTimeoutMillis: options.timeout } : {}),
    },
    options?.signal ?? new AbortController().signal,
  );

describe("Antigravity guided setup", () => {
  it("runs Google's installer when missing, updates an old CLI, and leaves a good one alone", async () => {
    const missing = await install(["not_installed", "signed_out"], agyExecOk("done"));
    assert.strictEqual(missing.answer.outcome, "done");
    assert.deepStrictEqual(missing.calls, [
      ["/bin/bash", "-c", `set -o pipefail; ${antigravityInstallCommand}`],
    ]);

    const old = await install(["unsupported_version", "ready"], agyExecOk("updated"));
    assert.deepStrictEqual(old.calls, [["/x/agy", "update"]]);

    const present = await install(["signed_out"], agyExecOk(""));
    assert.strictEqual(present.answer.outcome, "done");
    assert.strictEqual(present.calls.length, 0);
  });

  it("says why an install failed instead of claiming success", async () => {
    const offline = await install(["not_installed"], {
      exitCode: 1,
      stdout: "Querying release repository...",
      stderr: "warning\nFatal: Could not connect to the release server.\n",
      timedOut: false,
    });
    assert.strictEqual(offline.answer.outcome, "failed");
    assert.include(offline.answer.message ?? "", "Could not connect to the release server.");

    const vanished = await install(["not_installed", "not_installed"], agyExecOk("done"));
    assert.strictEqual(vanished.answer.outcome, "failed");

    const stillOld = await install(["unsupported_version"], agyExecOk("done"));
    assert.include(stillOld.answer.message ?? "", "older than 1.5.1");

    const failedUpdate = await install(["unsupported_version"], {
      ...agyExecOk(""),
      exitCode: 1,
    });
    assert.include(failedUpdate.answer.message ?? "", "update did not finish");

    // A first launch too slow for the version check is not an old version.
    let probed = 0;
    const slow = await installAntigravityCli(
      {
        probe: async () =>
          probed++ === 0 ? cap("not_installed") : cap("unsupported_version", "/x/agy", null),
        tracker: createProbeTracker(),
        configDir: null,
        discoveryDeps: { resolvedPath: () => "/usr/bin", execProbe: async () => agyExecOk("done") },
      },
      new AbortController().signal,
    );
    assert.include(slow.message ?? "", "couldn't check its version");
  });

  it("signs in through ACP and only reports done once the CLI agrees", async () => {
    const binary = fakeAgy("send({ id: msg.id, result: {} });");
    assert.deepStrictEqual(await signIn(binary), { outcome: "done", message: null });
    assert.strictEqual((await signIn(binary, { after: "signed_out" })).outcome, "failed");
  });

  it("reports a refusal, a timeout, a cancel, and a CLI without Google sign-in", async () => {
    const refused = fakeAgy(
      'send({ id: msg.id, error: { code: -32800, message: "Sign-in was cancelled." } });',
    );
    const waiting = fakeAgy("");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const [refusal, timeout, cancel, unsupported] = await Promise.all([
      signIn(refused),
      signIn(waiting, { timeout: 1_500 }),
      signIn(waiting, { signal: controller.signal }),
      signIn(fakeAgy("", "[]")),
    ]);
    assert.deepStrictEqual(refusal, { outcome: "failed", message: "Sign-in was cancelled." });
    assert.include(timeout.message ?? "", "timed out");
    assert.strictEqual(cancel.outcome, "cancelled");
    assert.include(unsupported.message ?? "", "agy login");
  });
});

describe("a Google sign-in nobody finishes", () => {
  it("says it timed out because its time is over, whatever the clock says", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.useFakeTimers(timersToPass);
    try {
      const asked = path.join(makeDir(), "asked");
      const agy = fakeAgy(`require("node:fs").writeFileSync(${JSON.stringify(asked)}, "");`);
      const pending = signIn(agy, { timeout: 300_000 });
      await passTimeOnce(() => existsSync(asked), 300_000);
      assert.strictEqual((await pending).message, "Google sign-in timed out. Try again.");

      // One that never says a word gets less time than a person in the browser.
      const greeted = path.join(makeDir(), "greeted");
      const mute = writeExecutableNodeScript(
        makeDir(),
        "agy",
        `process.stdin.on("data", () => require("node:fs").writeFileSync(${JSON.stringify(greeted)}, ""));`,
      );
      const unanswered = signIn(mute, { timeout: 300_000 });
      await passTimeOnce(() => existsSync(greeted), antigravityColdStartGraceMillis);
      assert.strictEqual((await unanswered).message, "Google sign-in timed out. Try again.");
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
    }
  });
});

describe("Provider setup wiring", () => {
  it("cancels a running step, lets a newer click replace it, and refuses other providers", async () => {
    const reasons: Array<unknown> = [];
    const adapter = {
      ...makeFakeAdapter({ provider: "antigravity" }),
      runSetupStep: (_step: ProviderSetupStep, signal: AbortSignal) =>
        new Promise<{ readonly outcome: "cancelled"; readonly message: null }>((resolve) => {
          signal.addEventListener("abort", () => {
            reasons.push(signal.reason);
            resolve({ outcome: "cancelled", message: null });
          });
        }),
    };
    const harness = makeDirectRuntimeHarness({
      adapters: [adapter, makeFakeAdapter({ provider: "codex" })],
    });
    const finished = () =>
      harness.outbound.flatMap(({ payload }) =>
        payload["_tag"] === "ProviderSetupFinished" ? [[payload.probeId, payload.outcome]] : [],
      );
    const run = (probeId: string, provider: "antigravity" | "codex", seq: number) =>
      harness.sendMain({ _tag: "RunProviderSetup", probeId, provider, step: "install" }, seq);
    harness.sendMain({ _tag: "Initialize", limits: defaultRunnerLimits }, 1);
    run("first", "antigravity", 2);
    run("second", "antigravity", 3);
    await waitFor(() => finished().length === 1);
    harness.sendMain({ _tag: "CancelProviderSetup", provider: "antigravity" }, 4);
    await waitFor(() => finished().length === 2);
    run("other", "codex", 5);
    await waitFor(() => finished().length === 3);
    assert.deepStrictEqual(finished(), [
      ["first", "cancelled"],
      ["second", "cancelled"],
      ["other", "failed"],
    ]);
    assert.deepStrictEqual(reasons, ["superseded", "cancelled"]);
    await harness.runtime.stop();
  });

  effectIt.effect("answers a step whose runner crashed instead of leaving it running", () =>
    Effect.gen(function* () {
      let started = false;
      const runner = makeScriptedRunnerFactory({
        onMainEnvelope: ({ payload }) => {
          started ||= payload["_tag"] === "RunProviderSetup";
        },
      });
      yield* withReadySupervisor(
        makeDir(),
        { spawnRunner: runner.factory, baseBackoffMillis: 20 },
        ({ supervisor }) =>
          Effect.gen(function* () {
            const step = yield* Effect.forkChild(
              supervisor.runProviderSetup("antigravity", "install"),
            );
            yield* waitForEffect(() => Effect.sync(() => started));
            runner.triggerExit();
            assert.strictEqual((yield* Fiber.join(step)).outcome, "failed");
          }),
      );
    }),
  );
});
