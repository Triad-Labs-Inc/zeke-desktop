import type { RunTarget, StudioActivityItem } from "@zeke/shared";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { createClaudeAttemptStreamTracker } from "../src/runner/adapters/claudeStreamHelpers.ts";
import type { CliDiscoveryDeps } from "../src/runner/adapters/cliDiscovery.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const readyClaudeDeps = (): CliDiscoveryDeps => ({
  resolvedPath: () => "/usr/local/bin",
  findBinary: () => "/usr/local/bin/claude",
  execProbe: async (_bin, args) =>
    args[0] === "--version"
      ? { exitCode: 0, stdout: "2.1.346 (Claude Code)", stderr: "", timedOut: false }
      : {
          exitCode: 0,
          stdout: JSON.stringify({ loggedIn: true }),
          stderr: "",
          timedOut: false,
        },
  discoverModels: async () => [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true }],
});

const claudeOpusTarget: RunTarget = {
  provider: "claude-code",
  providerInstanceId: "default",
  model: "claude-opus-5-5",
  options: { reasoningEffort: "medium", permissionMode: "supervised" },
};

describe("makeClaudeCodeAdapter background tasks and activity lifecycle", () => {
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
                  input: { command: "sleep 5", run_in_background: true },
                },
              ],
            },
          };
          yield {
            type: "system",
            subtype: "task_started",
            task_id: "task-bg-1",
            tool_use_id: "tu-bg",
            description: "sleep 5",
            is_backgrounded: true,
          };
          yield {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu-bg",
                  content: "Command running in background",
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              delta: {
                type: "text_delta",
                text: "Waiting 5 seconds; I'll reply when the timer finishes.",
              },
            },
          };
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "text",
                  text: "Waiting 5 seconds; I'll reply when the timer finishes.",
                },
              ],
            },
          };
          yield { type: "result", subtype: "success", is_error: false };
          assert.strictEqual(
            terminals.length,
            0,
            "Must not emit RunTerminal before stream finishes background tasks",
          );
          const bgBeforeNotify = activities.filter((item) => item.id === "tu-bg").at(-1);
          assert.strictEqual(bgBeforeNotify?.status, "running");

          yield {
            type: "system",
            subtype: "task_notification",
            task_id: "task-bg-1",
            tool_use_id: "tu-bg",
            status: "completed",
            summary: "sleep 5 exited 0",
          };
          yield {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              delta: {
                type: "text_delta",
                text: "The 5 seconds have passed, so I'm replying now as you asked.",
              },
            },
          };
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "text",
                  text: "The 5 seconds have passed, so I'm replying now as you asked.",
                },
              ],
            },
          };
          yield { type: "result", subtype: "success", is_error: false };
        })(),
    });

    const handle = await adapter.startRun({
      runId: "run-claude-bg",
      chatId: "chat-1",
      prompt: "can you wait 5 seconds and respond here?",
      workDir,
      inputsDir: path.join(workDir, "inputs"),
      attachments: [],
      target: claudeOpusTarget,
      providerSessionId: "ps-bg",
      nativeSessionRef: null,
      resumeGeneration: 0,
      abortSignal: new AbortController().signal,
      processHost: makeProcessHost({
        registerAndAwaitAck: async () => undefined,
        notifyExited: () => undefined,
      }),
      emitter: {
        emitStarted: () => undefined,
        emitTextDelta: (delta) => {
          deltas.push(delta);
        },
        emitActivity: (item) => {
          activities.push(item);
        },
        emitPlan: () => undefined,
        emitProviderSessionBound: () => undefined,
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => undefined,
        emitTerminal: (info) => {
          terminals.push(info);
        },
      },
    });
    await handle.done;

    assert.strictEqual(terminals.length, 1);
    assert.strictEqual(terminals[0]?.status, "completed");
    assert.strictEqual(
      deltas.join(""),
      "Waiting 5 seconds; I'll reply when the timer finishes.\n\nThe 5 seconds have passed, so I'm replying now as you asked.",
    );
    const fgLast = activities.filter((item) => item.id === "tu-fg").at(-1);
    const bgLast = activities.filter((item) => item.id === "tu-bg").at(-1);
    assert.strictEqual(fgLast?.status, "completed");
    assert.strictEqual(bgLast?.status, "completed");
  });

  it("handles out-of-order task events, tool_progress dedupe, split newline deltas, and ambient filtering", () => {
    const deltas: Array<string> = [];
    const activities: Array<StudioActivityItem> = [];
    const tracker = createClaudeAttemptStreamTracker({
      emitTextDelta: (delta) => deltas.push(delta),
      emitActivity: (item) => activities.push(item),
    });

    // Split "\n\n" across two deltas must not emit a third newline at the next turn boundary.
    tracker.emitText("Done.\n");
    tracker.emitText("\n");
    tracker.markTurnBoundary();
    tracker.emitText("Next turn.");
    assert.strictEqual(deltas.join(""), "Done.\n\nNext turn.");

    // tool_progress must not spam duplicate running rows or resurrect a settled tool.
    tracker.recordToolUse({
      id: "tu-edit",
      kind: "file",
      title: "Edit work/notes.md",
      backgrounded: false,
    });
    tracker.recordToolProgress({ id: "tu-edit", kind: "file", title: "Edit" });
    tracker.recordToolResult("tu-edit", false);
    tracker.recordToolProgress({ id: "tu-edit", kind: "file", title: "Edit" });
    const editEvents = activities.filter((item) => item.id === "tu-edit");
    assert.deepEqual(
      editEvents.map((item) => [item.title, item.status]),
      [
        ["Edit work/notes.md", "running"],
        ["Edit work/notes.md", "completed"],
      ],
    );

    // Race: placeholder tool_result arrives before task_started, then task_notification fails it.
    tracker.recordToolUse({
      id: "tu-race",
      kind: "command",
      title: "Bash",
      backgrounded: false,
    });
    tracker.recordToolResult("tu-race", false);
    tracker.recordTaskStarted({
      taskId: "task-race",
      toolUseId: "tu-race",
      description: "sleep 5",
      isBackgrounded: true,
      ambient: false,
    });
    tracker.recordTaskNotification({
      taskId: "task-race",
      toolUseId: null,
      status: "failed",
    });
    // Late task_updated after task_notification must never reopen a settled task.
    tracker.recordTaskUpdated({ taskId: "task-race", isBackgrounded: true, status: null });
    const raceEvents = activities.filter((item) => item.id === "tu-race");
    assert.deepEqual(
      raceEvents.map((item) => item.status),
      ["running", "completed", "running", "failed"],
    );

    // Ambient tasks are excluded; task_updated with terminal status settles cleanly.
    tracker.recordTaskStarted({
      taskId: "task-ambient",
      toolUseId: null,
      description: "watcher",
      isBackgrounded: true,
      ambient: true,
    });
    assert.strictEqual(
      activities.some((item) => item.id === "task-ambient"),
      false,
    );
    tracker.recordTaskStarted({
      taskId: "task-bg-2",
      toolUseId: null,
      description: "Background job",
      isBackgrounded: true,
      ambient: false,
    });
    tracker.recordTaskUpdated({ taskId: "task-bg-2", isBackgrounded: true, status: "killed" });
    assert.strictEqual(
      activities.filter((item) => item.id === "task-bg-2").at(-1)?.status,
      "failed",
    );
  });

  it("inserts a paragraph break after TodoWrite plan updates and leaves running tools non-failed on cancel", async () => {
    const workDir = makeTempDir("zeke-studio-claude-plan-cancel-");
    const deltas: Array<string> = [];
    const activities: Array<StudioActivityItem> = [];
    const terminals: Array<{ readonly status: string }> = [];
    const controller = new AbortController();

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: () =>
        (async function* () {
          yield {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Planning now." },
            },
          };
          yield {
            type: "assistant",
            message: {
              content: [
                { type: "text", text: "Planning now." },
                {
                  type: "tool_use",
                  id: "tu-plan",
                  name: "TodoWrite",
                  input: { todos: [{ id: "1", content: "Step 1", status: "in_progress" }] },
                },
              ],
            },
          };
          yield {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Starting step 1." },
            },
          };
          yield {
            type: "assistant",
            message: {
              content: [
                { type: "text", text: "Starting step 1." },
                { type: "tool_use", id: "tu-cancel", name: "Bash", input: { command: "sleep 60" } },
              ],
            },
          };
          controller.abort("user_stop");
          yield { type: "result", subtype: "success", is_error: false };
        })(),
    });

    const handle = await adapter.startRun({
      runId: "run-plan-cancel",
      chatId: "chat-1",
      prompt: "Plan and run",
      workDir,
      inputsDir: path.join(workDir, "inputs"),
      attachments: [],
      target: claudeOpusTarget,
      providerSessionId: "ps-plan",
      nativeSessionRef: null,
      resumeGeneration: 0,
      abortSignal: controller.signal,
      processHost: makeProcessHost({
        registerAndAwaitAck: async () => undefined,
        notifyExited: () => undefined,
      }),
      emitter: {
        emitStarted: () => undefined,
        emitTextDelta: (delta) => deltas.push(delta),
        emitActivity: (item) => activities.push(item),
        emitPlan: () => undefined,
        emitProviderSessionBound: () => undefined,
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => undefined,
        emitTerminal: (info) => terminals.push(info),
      },
    });
    await handle.done;

    assert.strictEqual(deltas.join(""), "Planning now.\n\nStarting step 1.");
    assert.strictEqual(terminals[0]?.status, "cancelled");
    assert.strictEqual(
      activities.filter((item) => item.id === "tu-cancel").at(-1)?.status,
      "running",
    );
  });
});
