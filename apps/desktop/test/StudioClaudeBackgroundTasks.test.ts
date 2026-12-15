import { canonicalStudioActivityId, type RunTarget, type StudioActivityItem } from "@zeke/shared";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { extractActivitiesForRun } from "../src/main/studio/studioProjection.ts";
import {
  handleAcpNotification,
  type TrackedAcpToolCall,
} from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import {
  createClaudeAttemptStreamTracker,
  describeClaudeToolActivity,
} from "../src/runner/adapters/claudeStreamHelpers.ts";
import type { CliDiscoveryDeps } from "../src/runner/adapters/cliDiscovery.ts";
import { mapCodexItemActivity } from "../src/runner/adapters/codexAdapter.ts";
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

  it("coalesces -heartbeat-<n> tool_progress IDs both live and in historical SQLite projections", () => {
    assert.strictEqual(
      canonicalStudioActivityId("toolu_01AcXMqSTMgUGpZAZjSkgx22-heartbeat-6"),
      "toolu_01AcXMqSTMgUGpZAZjSkgx22",
    );
    assert.strictEqual(canonicalStudioActivityId("-heartbeat-0"), "-heartbeat-0");

    // Live tracker coalesces heartbeat IDs onto the parent tool_use without duplicating steps.
    const liveActivities: Array<StudioActivityItem> = [];
    const tracker = createClaudeAttemptStreamTracker({
      emitTextDelta: () => undefined,
      emitActivity: (item) => liveActivities.push(item),
    });
    tracker.recordToolUse({
      id: "toolu_A",
      kind: "command",
      title: "Bash · Build workbook",
      detail: "python3 build_q4.py",
      backgrounded: false,
    });
    tracker.recordToolProgress({ id: "toolu_A-heartbeat-0", kind: "command", title: "Bash" });
    tracker.recordToolProgress({ id: "toolu_A-heartbeat-1", kind: "command", title: "Bash" });
    assert.strictEqual(liveActivities.length, 1);
    assert.strictEqual(liveActivities[0]?.title, "Bash · Build workbook");
    assert.strictEqual(liveActivities[0]?.detail, "python3 build_q4.py");

    // Historical SQLite projection collapses 3 real Bash calls + 13 heartbeats down to 3 steps.
    const historicalEvents: Array<{ readonly kind: string; readonly payload: unknown }> = [
      {
        kind: "activity",
        payload: {
          id: "toolu_A",
          kind: "command",
          title: "Bash · Install deps",
          detail: "pip install openpyxl",
          status: "running",
          startedAt: "2026-12-15T15:50:53.475Z",
        },
      },
      ...Array.from({ length: 7 }, (_, idx) => ({
        kind: "activity",
        payload: {
          id: `toolu_A-heartbeat-${idx}`,
          kind: "command",
          title: "Bash",
          status: "running",
          startedAt: `2026-12-15T15:5${Math.min(9, idx + 1)}:23.506Z`,
        },
      })),
      {
        kind: "activity",
        payload: {
          id: "toolu_B",
          kind: "command",
          title: "Bash · Check files",
          status: "completed",
          startedAt: "2026-12-15T15:54:31.483Z",
          finishedAt: "2026-12-15T15:54:33.483Z",
        },
      },
      {
        kind: "activity",
        payload: {
          id: "toolu_C",
          kind: "command",
          title: "Bash · Render charts",
          status: "running",
          startedAt: "2026-12-15T15:54:34.758Z",
        },
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        kind: "activity",
        payload: {
          id: `toolu_C-heartbeat-${idx}`,
          kind: "command",
          title: "Bash",
          status: "running",
          startedAt: `2026-12-15T15:55:0${idx}.796Z`,
        },
      })),
    ];

    const projected = extractActivitiesForRun(historicalEvents);
    assert.deepEqual(
      projected.map((item) => [item.id, item.title, item.detail ?? null]),
      [
        ["toolu_A", "Bash · Install deps", "pip install openpyxl"],
        ["toolu_B", "Bash · Check files", null],
        ["toolu_C", "Bash · Render charts", null],
      ],
    );
  });

  it("enriches Claude tool activity titles/details and records task_progress and tool_result error excerpts", () => {
    assert.deepEqual(
      describeClaudeToolActivity(
        "Bash",
        { description: "Generate Q4 workbook", command: "python3 scripts/build_q4.py" },
        null,
      ),
      { title: "Bash · Generate Q4 workbook", detail: "python3 scripts/build_q4.py" },
    );
    assert.deepEqual(
      describeClaudeToolActivity("Bash", { command: "ls -la work/\necho done" }, null),
      { title: "Bash · ls -la work/", detail: "ls -la work/\necho done" },
    );
    assert.deepEqual(
      describeClaudeToolActivity("Skill", { skill: "xlsx", args: "q4-model" }, null),
      { title: "Skill · xlsx", detail: "q4-model" },
    );
    assert.deepEqual(
      describeClaudeToolActivity("Grep", { pattern: "revenue", path: "work/q4" }, "work/q4"),
      { title: "Grep · revenue", detail: "work/q4" },
    );
    assert.deepEqual(
      describeClaudeToolActivity("WebSearch", { query: "Q4 SaaS benchmarks" }, null),
      { title: "WebSearch · Q4 SaaS benchmarks", detail: null },
    );
    assert.deepEqual(
      describeClaudeToolActivity(
        "Agent",
        { subagent_type: "research", description: "Audit formulas" },
        null,
      ),
      { title: "research · Audit formulas", detail: null },
    );

    const emitted: Array<StudioActivityItem> = [];
    const tracker = createClaudeAttemptStreamTracker({
      emitTextDelta: () => undefined,
      emitActivity: (item) => emitted.push(item),
    });
    tracker.recordToolUse({
      id: "tu-err",
      kind: "command",
      title: "Bash · Run script",
      detail: "python3 missing.py",
      backgrounded: false,
    });
    tracker.recordTaskStarted({
      taskId: "task-1",
      toolUseId: "tu-err",
      description: "Running script",
      isBackgrounded: false,
      ambient: false,
    });
    tracker.recordTaskProgress({
      taskId: "task-1",
      toolUseId: "tu-err",
      summary: "Loading openpyxl",
      description: "Running script",
    });
    tracker.recordToolResult("tu-err", true, "FileNotFoundError: missing.py");

    assert.strictEqual(emitted.at(-2)?.detail, "Loading openpyxl");
    assert.strictEqual(emitted.at(-1)?.status, "failed");
    assert.strictEqual(
      emitted.at(-1)?.detail,
      "Loading openpyxl\nError: FileNotFoundError: missing.py",
    );

    // Long 600-char command detail must reserve space for the Error suffix instead of truncating it away.
    const longCommand = `python3 -c "${"x".repeat(650)}"`;
    tracker.recordToolUse({
      id: "tu-long",
      kind: "command",
      title: "Bash · Long script",
      detail: longCommand,
      backgrounded: false,
    });
    tracker.recordToolResult("tu-long", true, "SyntaxError: invalid token");
    const longFailed = emitted.filter((item) => item.id === "tu-long").at(-1);
    assert.strictEqual(longFailed?.status, "failed");
    assert.ok(longFailed?.detail?.endsWith("Error: SyntaxError: invalid token"));
    assert.ok((longFailed?.detail?.length ?? 0) <= 600);

    // 120-char parent ID + `-heartbeat-0` (132 chars) must still coalesce before 128-char clamp.
    const longParentId = `toolu_${"a".repeat(114)}`;
    tracker.recordToolUse({
      id: longParentId,
      kind: "command",
      title: "Bash · Long ID command",
      backgrounded: false,
    });
    tracker.recordToolProgress({
      id: `${longParentId}-heartbeat-0`,
      kind: "command",
      title: "Bash",
    });
    assert.strictEqual(emitted.filter((item) => item.id.startsWith("toolu_aaaa")).length, 1);
  });

  it("settles heartbeat-only historical activities and enriches Codex & Antigravity tool updates", () => {
    // Heartbeat-only historical activity must still accept its terminal completion row.
    const heartbeatOnly = extractActivitiesForRun([
      {
        kind: "activity",
        payload: {
          id: "toolu_only-heartbeat-0",
          kind: "command",
          title: "Bash",
          status: "running",
          startedAt: "2026-12-15T15:50:00.000Z",
        },
      },
      {
        kind: "activity",
        payload: {
          id: "toolu_only-heartbeat-1",
          kind: "command",
          title: "Bash",
          status: "running",
          startedAt: "2026-12-15T15:50:30.000Z",
        },
      },
      {
        kind: "activity",
        payload: {
          id: "toolu_only-heartbeat-0",
          kind: "command",
          title: "Bash",
          status: "completed",
          startedAt: "2026-12-15T15:50:00.000Z",
          finishedAt: "2026-12-15T15:50:42.000Z",
        },
      },
    ]);
    assert.strictEqual(heartbeatOnly.length, 1);
    assert.strictEqual(heartbeatOnly[0]?.id, "toolu_only");
    assert.strictEqual(heartbeatOnly[0]?.status, "completed");
    assert.strictEqual(heartbeatOnly[0]?.finishedAt, "2026-12-15T15:50:42.000Z");

    // Codex item activity enrichment (long command + non-zero exit code, fileChange, webSearch, reasoning).
    const codexFailedCmd = mapCodexItemActivity(
      {
        id: "cmd-1",
        type: "commandExecution",
        command: ["python3", "-c", "y".repeat(640)],
        exitCode: 2,
      },
      "completed",
    );
    assert.strictEqual(codexFailedCmd?.status, "failed");
    assert.ok(codexFailedCmd?.detail?.endsWith("Exit code 2"));
    assert.ok((codexFailedCmd?.detail?.length ?? 0) <= 600);

    const codexFiles = mapCodexItemActivity(
      {
        id: "fc-1",
        type: "fileChange",
        changes: [{ path: "work/a.xlsx" }, { path: "work/b.pptx" }],
      },
      "completed",
    );
    assert.strictEqual(codexFiles?.title, "Update 2 files");
    assert.strictEqual(codexFiles?.detail, "work/a.xlsx, work/b.pptx");

    const codexSearch = mapCodexItemActivity(
      { id: "ws-1", type: "webSearch", query: "Q4 benchmarks" },
      "completed",
    );
    assert.strictEqual(codexSearch?.title, "WebSearch · Q4 benchmarks");

    const codexThinking = mapCodexItemActivity({ id: "th-1", type: "reasoning" }, "running");
    assert.strictEqual(codexThinking?.title, "Thinking");

    // Antigravity incremental tool_call_update without title/kind preserves initial title, kind, and detail.
    const acpActivities: Array<StudioActivityItem> = [];
    const trackedTools = new Map<string, TrackedAcpToolCall>();
    const fakeInput = {
      emitter: {
        emitStarted: () => undefined,
        emitTextDelta: () => undefined,
        emitActivity: (item: StudioActivityItem) => acpActivities.push(item),
        emitPlan: () => undefined,
        emitProviderSessionBound: () => undefined,
        requestApproval: async () => ({ decision: "denied" as const, decisionNote: null }),
        emitApprovalSettled: () => undefined,
        emitTerminal: () => undefined,
      },
    };

    handleAcpNotification(
      fakeInput,
      {
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "acp-1",
            kind: "execute",
            title: "Run pytest",
            status: "in_progress",
            rawInput: { command: "pytest tests/" },
          },
        },
      },
      trackedTools,
    );
    handleAcpNotification(
      fakeInput,
      {
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "acp-1",
            status: "completed",
          },
        },
      },
      trackedTools,
    );
    assert.strictEqual(acpActivities.length, 2);
    assert.strictEqual(acpActivities[1]?.kind, "command");
    assert.strictEqual(acpActivities[1]?.title, "Run pytest");
    assert.strictEqual(acpActivities[1]?.detail, "pytest tests/");
    assert.strictEqual(acpActivities[1]?.status, "completed");
    assert.strictEqual(acpActivities[1]?.startedAt, acpActivities[0]?.startedAt);
  });
});
