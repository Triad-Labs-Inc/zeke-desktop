import {
  canonicalStudioActivityId,
  type RunTarget,
  StudioActivityItem,
  type StudioPlan,
} from "@zeke/shared";
import { Schema } from "effect";
import { afterEach, assert, describe, it } from "vitest";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import {
  createClaudeAttemptStreamTracker,
  describeClaudeToolActivity,
  extractClaudePlanFromToolUse,
} from "../src/runner/adapters/claudeStreamHelpers.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
} from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const decodeActivity = Schema.decodeUnknownSync(StudioActivityItem);

const readyClaudeDeps = () => makeReadyClaudeDiscoveryDeps("claude-opus-4-6");

const claudeTarget: RunTarget = {
  provider: "claude-code",
  providerInstanceId: "claude-code:default",
  model: "claude-opus-4-6",
  options: { reasoningEffort: "medium", permissionMode: "supervised" },
};

describe("Claude Code background tasks, stream helpers, and activity lifecycle", () => {
  it("streams background-task follow-up replies after first result and settles activity status", async () => {
    const workDir = makeTempDir("zeke-studio-claude-bg-");
    const deltas: Array<string> = [];
    const activities: Array<StudioActivityItem> = [];
    const terminals: Array<{
      readonly status: string;
      readonly errorMessage?: string | null;
    }> = [];

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: () =>
        (async function* () {
          yield { type: "system", subtype: "init", session_id: "claude-bg-sess" };
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu-fg",
                  name: "Read",
                  input: { file_path: "work/notes.md" },
                },
              ],
            },
          };
          yield {
            type: "user",
            message: {
              content: [{ type: "tool_result", tool_use_id: "tu-fg", is_error: false }],
            },
          };
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu-bg",
                  name: "Bash",
                  input: { command: "sleep 5 && echo done", run_in_background: true },
                },
              ],
            },
          };
          yield {
            type: "system",
            subtype: "task_started",
            task_id: "task-bg-1",
            tool_use_id: "tu-bg",
            description: "sleep 5 && echo done",
            is_backgrounded: true,
          };
          yield {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu-bg",
                  is_error: false,
                  content: "Command running in background with ID: task-bg-1",
                },
              ],
            },
          };
          yield {
            type: "stream_event",
            session_id: "claude-bg-sess",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Started background job." },
            },
          };
          yield { type: "result", subtype: "success", session_id: "claude-bg-sess" };
          yield {
            type: "system",
            subtype: "task_progress",
            task_id: "task-bg-1",
            tool_use_id: "tu-bg",
            summary: "Halfway through",
            description: "sleep 5",
          };
          yield {
            type: "system",
            subtype: "task_notification",
            task_id: "task-bg-1",
            tool_use_id: "tu-bg",
            status: "completed",
          };
          yield {
            type: "stream_event",
            session_id: "claude-bg-sess",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Background job finished with output: done" },
            },
          };
          yield { type: "result", subtype: "success", session_id: "claude-bg-sess" };
        })(),
    });

    const handle = await adapter.startRun({
      runId: "run-bg-1",
      chatId: "chat-bg-1",
      prompt: "Run a background job",
      workDir,
      protectedRoots: [],
      inputsDir: null,
      attachments: [],
      target: claudeTarget,
      providerSessionId: null,
      nativeSessionRef: null,
      resumeGeneration: 0,
      processHost: makeProcessHost({ registerAndAwaitAck: async () => {}, notifyExited: () => {} }),
      abortSignal: new AbortController().signal,
      emitter: {
        emitStarted: () => {},
        emitTextDelta: (d) => deltas.push(d),
        emitActivity: (item) => activities.push(decodeActivity(item)),
        emitPlan: () => {},
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => {},
        emitProviderSessionBound: () => {},
        emitTerminal: (info) => terminals.push(info),
      },
    });
    await handle.done;

    assert.strictEqual(terminals.length, 1);
    assert.strictEqual(terminals[0]?.status, "completed");
    assert.strictEqual(
      deltas.join(""),
      "Started background job.\n\nBackground job finished with output: done",
    );

    const bgEvents = activities.filter((a) => a.id === "tu-bg");
    // Must stay running across placeholder tool_result, update detail on task_progress, and complete on task_notification.
    assert.strictEqual(bgEvents[0]?.status, "running");
    assert.strictEqual(bgEvents[0]?.finishedAt, null);
    assert.isTrue(bgEvents.some((a) => a.status === "running" && a.detail === "Halfway through"));
    const finalBg = bgEvents.at(-1);
    assert.strictEqual(finalBg?.status, "completed");
    assert.isNotNull(finalBg?.finishedAt);
  });

  it("reopens a backgrounded activity if placeholder tool_result arrives before task_started", () => {
    const emitted: Array<StudioActivityItem> = [];
    const tracker = createClaudeAttemptStreamTracker({
      emitTextDelta: () => {},
      emitActivity: (item) => emitted.push(decodeActivity(item)),
    });

    tracker.recordToolUse({
      id: "tu-race",
      kind: "command",
      title: "Bash · long build",
      detail: "pnpm build",
      backgrounded: false,
    });
    tracker.recordToolResult("tu-race", false);
    assert.strictEqual(emitted.at(-1)?.status, "completed");

    // Late task_started reveals it was backgrounded.
    tracker.recordTaskStarted({
      taskId: "task-race",
      toolUseId: "tu-race",
      description: "long build",
      isBackgrounded: true,
      ambient: false,
    });
    assert.strictEqual(emitted.at(-1)?.status, "running");
    assert.strictEqual(emitted.at(-1)?.finishedAt, null);

    tracker.recordTaskUpdated({
      taskId: "task-race",
      isBackgrounded: true,
      status: "failed",
    });
    assert.strictEqual(emitted.at(-1)?.status, "failed");
    assert.isNotNull(emitted.at(-1)?.finishedAt);
  });

  it("coalesces periodic heartbeat IDs onto parent tool_use_id and clamps long error details", () => {
    const emitted: Array<StudioActivityItem> = [];
    const tracker = createClaudeAttemptStreamTracker({
      emitTextDelta: () => {},
      emitActivity: (item) => emitted.push(decodeActivity(item)),
    });

    const longParent = `toolu_${"a".repeat(118)}`;
    assert.strictEqual(canonicalStudioActivityId(`${longParent}-heartbeat-42`), longParent);

    tracker.recordToolUse({
      id: longParent,
      kind: "command",
      title: "Bash · run script",
      detail: "x".repeat(580),
      backgrounded: false,
    });
    // Heartbeat progress must NOT emit a duplicate row.
    tracker.recordToolProgress({
      id: `${longParent}-heartbeat-1`,
      kind: "command",
      title: "Bash",
    });
    assert.strictEqual(emitted.length, 1);

    tracker.recordToolResult(longParent, true, "Permission denied at line 99");
    assert.strictEqual(emitted.length, 2);
    assert.strictEqual(emitted[1]?.status, "failed");
    assert.include(emitted[1]?.detail ?? "", "Error: Permission denied at line 99");
    assert.isAtMost((emitted[1]?.detail ?? "").length, 600);
  });

  it("formats descriptive activity labels and extracts plans from TodoWrite / TaskCreate / TaskUpdate", () => {
    const bashDesc = describeClaudeToolActivity(
      "Bash",
      { description: "Run unit tests", command: "pnpm test" },
      null,
    );
    assert.strictEqual(bashDesc.title, "Bash · Run unit tests");
    assert.strictEqual(bashDesc.detail, "pnpm test");

    const grepDesc = describeClaudeToolActivity(
      "Grep",
      { pattern: "makeClaudeCodeAdapter", path: "src/runner" },
      "src/runner",
    );
    assert.strictEqual(grepDesc.title, "Grep · makeClaudeCodeAdapter");
    assert.strictEqual(grepDesc.detail, "src/runner");

    const todoPlan: StudioPlan | null = extractClaudePlanFromToolUse(
      "TodoWrite",
      {
        todos: [
          { id: "s1", content: "Inspect SDK", status: "completed" },
          { id: "s2", content: "Wire adapter", status: "in_progress" },
        ],
      },
      [],
    );
    assert.isNotNull(todoPlan);
    assert.strictEqual(todoPlan?.steps.length, 2);
    assert.strictEqual(todoPlan?.steps[0]?.status, "completed");
    assert.strictEqual(todoPlan?.steps[1]?.status, "in_progress");

    const created = extractClaudePlanFromToolUse(
      "TaskCreate",
      { taskId: "t1", subject: "Verify Mac build" },
      [],
    );
    assert.strictEqual(created?.steps.length, 1);
    const updated = extractClaudePlanFromToolUse(
      "TaskUpdate",
      { taskId: "t1", status: "done" },
      created?.steps ?? [],
    );
    assert.strictEqual(updated?.steps[0]?.status, "completed");

    // Unmatched `TaskUpdate` must return null instead of emitting a spurious PlanUpdated.
    const unmatched = extractClaudePlanFromToolUse(
      "TaskUpdate",
      { taskId: "nonexistent", status: "completed" },
      created?.steps ?? [],
    );
    assert.isNull(unmatched);
  });

  it("rebinds TaskCreate steps without input taskId using real tool_result IDs so TaskUpdate completes them", async () => {
    const workDir = makeTempDir("zeke-studio-claude-taskid-");
    const plans: Array<StudioPlan> = [];

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: () =>
        (async function* () {
          yield { type: "system", subtype: "init", session_id: "sess-task-ids" };
          // TaskCreate #1 (no taskId in toolInput) -> structured `tool_use_result.task.id`.
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu-tc-1",
                  name: "TaskCreate",
                  input: { subject: "Inspect schema", description: "Check fields" },
                },
              ],
            },
          };
          yield {
            type: "user",
            tool_use_result: { task: { id: "42", subject: "Inspect schema" } },
            message: {
              content: [
                { type: "tool_result", tool_use_id: "tu-tc-1", content: "Task #42 created" },
              ],
            },
          };
          // TaskCreate #2 (no taskId in toolInput) -> text-only tool_result content.
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu-tc-2",
                  name: "TaskCreate",
                  input: { subject: "Ship fix", description: "Push commit" },
                },
              ],
            },
          };
          yield {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu-tc-2",
                  content: [{ type: "text", text: "Task #99 created successfully: Ship fix" }],
                },
              ],
            },
          };
          // TaskCreate #3 fails -> provisional step must be pruned.
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu-tc-3",
                  name: "TaskCreate",
                  input: { subject: "Should be pruned", description: "Fails" },
                },
              ],
            },
          };
          yield {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu-tc-3",
                  is_error: true,
                  content: "Rejected",
                },
              ],
            },
          };
          // Later TaskUpdate calls reference the real server-assigned IDs (`"42"`, `"99"`).
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "tu-tu-1",
                  name: "TaskUpdate",
                  input: { taskId: "42", status: "completed" },
                },
                {
                  type: "tool_use",
                  id: "tu-tu-2",
                  name: "TaskUpdate",
                  input: { taskId: "99", status: "in_progress" },
                },
              ],
            },
          };
          yield { type: "result", subtype: "success", session_id: "sess-task-ids" };
        })(),
    });

    const handle = await adapter.startRun({
      runId: "run-task-rebind",
      chatId: "chat-task-rebind",
      prompt: "Track tasks",
      fallbackPrompt: null,
      workDir,
      protectedRoots: [],
      inputsDir: null,
      attachments: [],
      target: claudeTarget,
      providerSessionId: null,
      nativeSessionRef: null,
      resumeGeneration: 0,
      processHost: makeProcessHost({
        registerAndAwaitAck: async () => {},
        notifyExited: () => {},
      }),
      abortSignal: new AbortController().signal,
      emitter: {
        emitStarted: () => {},
        emitTextDelta: () => {},
        emitActivity: () => {},
        emitPlan: (plan) => plans.push(plan),
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => {},
        emitProviderSessionBound: () => {},
        emitTerminal: () => {},
      },
    });
    await handle.done;

    const finalPlan = plans[plans.length - 1];
    assert.isDefined(finalPlan);
    assert.deepStrictEqual(finalPlan?.steps, [
      { id: "42", label: "Inspect schema", status: "completed" },
      { id: "99", label: "Ship fix", status: "in_progress" },
    ]);
  });
});
