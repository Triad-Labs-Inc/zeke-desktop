import type { StudioActivityItem } from "@zeke/shared";
import { afterEach, assert, describe, it } from "vitest";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { withParagraphBreaks } from "../src/runner/adapters/paragraphBreaks.ts";
import type { AdapterRunEmitter } from "../src/runner/HarnessAdapter.ts";
import {
  makeAntigravityRunInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
} from "./studioAntigravityTestHelpers.ts";
import {
  makeCodexRunInput,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
} from "./studioCodexTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const step = (id: string, status: StudioActivityItem["status"]): StudioActivityItem => ({
  id,
  kind: "command",
  title: `Run ${id}`,
  detail: null,
  status,
  startedAt: "2026-12-16T08:00:00.000Z",
  finishedAt: status === "running" ? null : "2026-12-16T08:00:01.000Z",
});

/** One Codex turn: text, a command, more text. */
const sendCodexTurnWithCommand = (send: (payload: Record<string, unknown>) => void) => {
  const params = { threadId: "thr-p1", turnId: "turn-p1" };
  const command = { type: "commandExecution", id: "cmd-1", command: "ls", status: "running" };
  send({
    jsonrpc: "2.0",
    method: "item/agentMessage/delta",
    params: { ...params, itemId: "msg-1", delta: "Let me look." },
  });
  send({ jsonrpc: "2.0", method: "item/started", params: { ...params, item: command } });
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: { ...params, item: { ...command, status: "completed", exitCode: 0 } },
  });
  send({
    jsonrpc: "2.0",
    method: "item/agentMessage/delta",
    params: { ...params, itemId: "msg-2", delta: "Found two files." },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thr-p1", turn: { id: "turn-p1", status: "completed" } },
  });
};

const recordingEmitter = () => {
  let text = "";
  const activities: Array<StudioActivityItem> = [];
  const emitter: AdapterRunEmitter = {
    emitStarted: () => {},
    emitTextDelta: (delta) => {
      text += delta;
    },
    emitActivity: (item) => activities.push(item),
    emitPlan: () => {},
    requestApproval: async () => ({ decision: "denied", decisionNote: null }),
    emitApprovalSettled: () => {},
    emitProviderSessionBound: () => {},
    emitTerminal: () => {},
  };
  return { emitter, text: () => text, activities };
};

describe("withParagraphBreaks", () => {
  it("starts a new paragraph when prose resumes after a new step, and only then", () => {
    const rec = recordingEmitter();
    const wrapped = withParagraphBreaks(rec.emitter);

    // A step before any prose never adds a leading break.
    wrapped.emitActivity(step("a", "running"));
    wrapped.emitTextDelta("Let me check.");
    wrapped.emitActivity(step("b", "running"));
    // Updates to steps already shown are not boundaries.
    wrapped.emitActivity(step("a", "completed"));
    wrapped.emitTextDelta("Found ");
    wrapped.emitTextDelta("it.");
    wrapped.emitActivity(step("b", "completed"));
    wrapped.emitTextDelta(" Done.");

    assert.strictEqual(rec.text(), "Let me check.\n\nFound it. Done.");
    assert.lengthOf(rec.activities, 4);
  });

  it("tops up existing newlines instead of stacking them, and folds heartbeats into their step", () => {
    const rec = recordingEmitter();
    const wrapped = withParagraphBreaks(rec.emitter);

    wrapped.emitTextDelta("One.\n");
    wrapped.emitActivity(step("tool-1", "running"));
    wrapped.emitTextDelta("Two.\n\n");
    wrapped.emitActivity(step("tool-2", "running"));
    wrapped.emitTextDelta("Three.");
    wrapped.emitActivity(step("tool-2-heartbeat-0", "running"));
    wrapped.emitTextDelta(" Still three.");
    wrapped.emitActivity(step("tool-3", "running"));
    wrapped.emitTextDelta("\nFour.");

    assert.strictEqual(rec.text(), "One.\n\nTwo.\n\nThree. Still three.\n\nFour.");
  });
});

describe("paragraph breaks after tool calls", () => {
  it("Codex: prose that resumes after a command starts a new paragraph", async () => {
    const workDir = makeTempDir("zeke-codex-paragraphs-");
    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async () =>
        makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.4" } });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-p1" } } });
          } else if (method === "turn/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-p1" } } });
            setTimeout(() => sendCodexTurnWithCommand(send), 10);
          }
        }),
    });

    let text = "";
    let steps = 0;
    let status: string | undefined;
    const handle = await adapter.startRun(
      makeCodexRunInput({
        workDir,
        onDelta: (delta) => {
          text += delta;
        },
        onActivity: () => {
          steps += 1;
        },
        onTerminal: (info) => {
          status = info.status;
        },
      }),
    );
    await handle.done;
    adapter.dispose?.();

    assert.strictEqual(status, "completed");
    assert.isAtLeast(steps, 1);
    assert.strictEqual(text, "Let me look.\n\nFound two files.");
  });

  it("Antigravity: prose that resumes after a tool call starts a new paragraph", async () => {
    const workDir = makeTempDir("zeke-agy-paragraphs-");
    const sessionId = "acp-paragraphs-1";
    const update = (value: Record<string, unknown>) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: value },
    });
    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeStandardMockAcpServer({
          sessionId,
          onPrompt: (msg, send) => {
            send(
              update({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Reading the brief." },
              }),
            );
            send(
              update({
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                title: "Read brief.md",
                kind: "read",
                status: "in_progress",
              }),
            );
            send(
              update({
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-1",
                status: "completed",
              }),
            );
            send(
              update({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "It asks for three slides." },
              }),
            );
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          },
        }),
    });

    let text = "";
    const steps: Array<StudioActivityItem> = [];
    let status: string | undefined;
    const handle = await adapter.startRun(
      makeAntigravityRunInput({
        workDir,
        onDelta: (delta) => {
          text += delta;
        },
        onActivity: (item) => steps.push(item),
        onTerminal: (info) => {
          status = info.status;
        },
      }),
    );
    await handle.done;
    adapter.dispose?.();

    assert.strictEqual(status, "completed");
    assert.deepStrictEqual(
      steps.map((item) => item.status),
      ["running", "completed"],
    );
    assert.strictEqual(text, "Reading the brief.\n\nIt asks for three slides.");
  });
});
