import type { ConnectionCatalog, RunnerToMainEnvelope, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  cleanupTempDirs,
  makeDirectRuntimeHarness,
  makePairedRunnerFactory,
  makeStartRunCommand,
  makeTempDir,
  startAndDispatchRun,
  waitFor,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";

/** The connection frames, between a runner and a main that are both real. */

afterEach(cleanupTempDirs);

const scope: StudioScope = { accountId: "account", workspaceId: "workspace" };
const catalog: ConnectionCatalog = {
  tools: [{ name: "linear_find", description: "", inputSchema: { type: "object" } }],
  notice: null,
};
const limits = {
  maxInFlightBytesPerRun: 1024 * 1024,
  maxInFlightBytesGlobal: 8 * 1024 * 1024,
  controlReserveBytes: 256 * 1024,
};

type Payload = RunnerToMainEnvelope["payload"];

const isTagged =
  <Tag extends Payload["_tag"]>(tag: Tag) =>
  (payload: Payload): payload is Extract<Payload, { readonly _tag: Tag }> =>
    payload["_tag"] === tag;

/** An agent that stays at work, and hands the test what its run was given. */
const makeWaitingAgent = () => {
  const runs: Array<AdapterRunInput> = [];
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter({ provider: "claude-code" }),
    startRun: async (input) => {
      runs.push(input);
      input.emitter.emitStarted();
      return {
        cancel: async () => {},
        done: new Promise<void>((resolve) => {
          input.abortSignal.addEventListener("abort", () => resolve());
        }),
      };
    },
  };
  return { runs, adapter };
};

const startRuntime = (mainCallTimeoutMillis?: number) => {
  const agent = makeWaitingAgent();
  const harness = makeDirectRuntimeHarness({
    adapters: [agent.adapter],
    ...(mainCallTimeoutMillis === undefined ? {} : { mainCallTimeoutMillis }),
  });
  harness.sendMain({ _tag: "Initialize", limits }, 1);
  const sent = <Tag extends Payload["_tag"]>(tag: Tag) =>
    harness.outbound.map(({ payload }) => payload).filter(isTagged(tag));
  return { ...agent, ...harness, sent };
};

const startRun = async (world: ReturnType<typeof startRuntime>, runId = "run-1", more = {}) => {
  world.sendMain({ ...makeStartRunCommand(runId, `chat-${runId}`, "/tmp"), ...more }, 2);
  await waitFor(() => world.runs.some((run) => run.runId === runId));
  return world.runs.find((run) => run.runId === runId);
};

describe("the runner's side", () => {
  it("asks main for the tools, and hears when they change", async () => {
    const world = startRuntime();
    const run = await startRun(world);
    let changes = 0;
    const stop = run?.connectionTools?.onChanged(() => (changes += 1));
    const asked = run?.connectionTools?.catalog();
    await waitFor(() => world.sent("connection_catalog_request").length === 1);
    const [request] = world.sent("connection_catalog_request");
    world.sendMain(
      {
        _tag: "connection_catalog_response",
        requestId: request?.requestId ?? "",
        runId: "run-1",
        catalog,
      },
      3,
    );
    expect(await asked).toEqual(catalog);
    world.sendMain({ _tag: "connection_catalog_changed", runId: "another" }, 4);
    world.sendMain({ _tag: "connection_catalog_changed", runId: "run-1" }, 5);
    expect(changes).toBe(1);
    stop?.();
    world.sendMain({ _tag: "connection_catalog_changed", runId: "run-1" }, 6);
    expect(changes).toBe(1);
    await world.runtime.stop();
  });

  it("does not take asking for the tools for a sign that the agent has its prompt", async () => {
    const world = startRuntime(20);
    const run = await startRun(world);
    expect(await run?.connectionTools?.catalog()).toEqual({ tools: [], notice: null });
    run?.emitter.emitTerminal({ status: "failed" });
    expect(world.sent("RunTerminal")[0]?.neverReachedAgent).toBe(true);
    await world.runtime.stop();
  });

  it("gives a run that may only read no apps at all", async () => {
    const world = startRuntime();
    const run = await startRun(world, "run-1", { readOnly: true });
    expect(run?.zekeTools).toBeDefined();
    expect(run?.connectionTools).toBeUndefined();
    await world.runtime.stop();
  });

  it("waits past the time other calls to main may take, and takes the answer once", async () => {
    const world = startRuntime(20);
    const run = await startRun(world);
    let answer: unknown;
    const call = run?.connectionTools
      ?.call("linear_find", { text: "spring" }, new AbortController().signal)
      .then((response) => (answer = response));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(answer).toBeUndefined();
    const [request] = world.sent("connection_tool_request");
    expect(request).toMatchObject({ tool: "linear_find", arguments: { text: "spring" } });
    const respond = (text: string) =>
      world.sendMain(
        {
          _tag: "connection_tool_response",
          requestId: request?.requestId ?? "",
          runId: "run-1",
          response: { ok: true, content: [{ type: "text", text }], isError: false },
        },
        3,
      );
    respond("first");
    respond("second");
    await call;
    expect(answer).toMatchObject({ content: [{ text: "first" }] });
    await world.runtime.stop();
  });

  it("tells main when the agent waits no longer, once, and only while it is unanswered", async () => {
    const world = startRuntime();
    const run = await startRun(world);
    const leaving = new AbortController();
    const call = run?.connectionTools?.call("linear_find", {}, leaving.signal);
    leaving.abort();
    await expect(call).rejects.toThrow("call_cancelled");
    expect(world.sent("connection_tool_cancelled")).toEqual([
      {
        _tag: "connection_tool_cancelled",
        requestId: world.sent("connection_tool_request")[0]?.requestId,
        runId: "run-1",
      },
    ]);
    // One that had left before it asked never reaches main.
    await expect(run?.connectionTools?.call("linear_find", {}, leaving.signal)).rejects.toThrow(
      "call_cancelled",
    );
    expect(world.sent("connection_tool_request")).toHaveLength(1);
    // One that has its answer is over, though its agent leaves later.
    const later = new AbortController();
    const answered = run?.connectionTools?.call("linear_find", {}, later.signal);
    expect(getEventListeners(later.signal, "abort")).toHaveLength(1);
    world.sendMain(
      {
        _tag: "connection_tool_response",
        requestId: world.sent("connection_tool_request")[1]?.requestId ?? "",
        runId: "run-1",
        response: { ok: true, content: [], isError: false },
      },
      3,
    );
    expect(await answered).toMatchObject({ ok: true });
    expect(getEventListeners(later.signal, "abort")).toHaveLength(0);
    later.abort();
    expect(world.sent("connection_tool_cancelled")).toHaveLength(1);
    await world.runtime.stop();
  });

  it("ends every open call with its run", async () => {
    const world = startRuntime();
    const run = await startRun(world);
    const call = run?.connectionTools?.call("linear_find", {}, new AbortController().signal);
    run?.emitter.emitTerminal({ status: "completed" });
    await expect(call).rejects.toThrow("run_completed");
    expect(await run?.connectionTools?.catalog()).toEqual({ tools: [], notice: null });
    await world.runtime.stop();
  });

  it("refuses arguments over the limit, and more calls at once than one run may have", async () => {
    const world = startRuntime();
    const run = await startRun(world);
    const { signal } = new AbortController();
    expect(
      await run?.connectionTools?.call("linear_find", { text: "x".repeat(1024 * 1024) }, signal),
    ).toMatchObject({ ok: false, error: "limit_exceeded" });
    // Longer than Zeke's own tools may take, and within what an app's may.
    const calls = Array.from({ length: 32 }, () =>
      run?.connectionTools?.call("linear_find", { text: "x".repeat(200 * 1024) }, signal),
    );
    for (const call of calls) call?.catch(() => undefined);
    expect(world.sent("connection_tool_request")).toHaveLength(32);
    expect(await run?.connectionTools?.call("linear_find", {}, signal)).toMatchObject({
      ok: false,
      error: "limit_exceeded",
    });
    await world.runtime.stop();
  });
});

describe("main without anything connected", () => {
  it("answers every request, so no agent waits for good", async () => {
    const agent = makeWaitingAgent();
    const { factory } = makePairedRunnerFactory({ adapters: () => [agent.adapter] });
    const root = makeTempDir();
    await Effect.runPromise(
      withReadySupervisor(root, { spawnRunner: factory }, ({ store }) =>
        Effect.gen(function* () {
          yield* store.openScope(scope);
          const chat = yield* store.createChat(scope, { title: "Spring" });
          yield* startAndDispatchRun({
            scope,
            chatId: chat.chatId,
            clientRequestId: "request-1",
            prompt: "Go",
            workDir: root,
          });
          yield* Effect.promise(async () => {
            await waitFor(() => agent.runs.length === 1);
            const tools = agent.runs[0]?.connectionTools;
            expect(await tools?.catalog()).toEqual({ tools: [], notice: null });
            expect(
              await tools?.call("linear_find", {}, new AbortController().signal),
            ).toMatchObject({ ok: false, error: "unavailable" });
          });
        }),
      ),
    );
  });
});
