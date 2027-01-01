import { assert, describe, it } from "@effect/vitest";
import type { StudioActivityItem, StudioProvider } from "@zeke/shared";
import { studioActivityKinds } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { stepWords } from "../src/main/studio/studioThreadReading.ts";
import { makeStudioZekeTools } from "../src/main/studio/studioZekeTools.ts";
import type {
  AdapterApprovalRequest,
  AdapterRunEmitter,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { handleAcpNotification } from "../src/runner/adapters/antigravityProtocol.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  claudeActivityKindForTool,
  createClaudeAttemptStreamTracker,
  describeClaudeToolActivity,
} from "../src/runner/adapters/claudeStreamHelpers.ts";
import { createCodexTurnRouter } from "../src/runner/adapters/codexRouting.ts";
import {
  createOpenCodeStreamState,
  evaluateOpenCodePermissionRequest,
  handleOpenCodeSseEvent,
} from "../src/runner/adapters/opencodeProtocol.ts";
import {
  createPiEventHandlerState,
  evaluatePiToolGate,
  handlePiRpcStreamEvent,
} from "../src/runner/adapters/piProtocol.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { cleanupTempDirs, makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
import {
  noQuestionTools,
  noSpaceTools,
  noStudioWorkspace,
  scopeA,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

const secret = "sk-live-4242";
const command = `curl -H "Authorization: Bearer ${secret}" https://api.example.test/pay`;
/** Outside every folder a run may write, so each harness has to ask. */
const filePath = "/private-place/customer-name/plan.md";

/** What a harness left behind for one command, and one file change, it had to ask for. */
interface Trace {
  readonly approvals: Array<AdapterApprovalRequest>;
  readonly steps: Array<StudioActivityItem>;
}

const unused = () => undefined;

type Harness = (input: AdapterRunInput) => Promise<void>;

const trace = async (provider: StudioProvider, harness: Harness): Promise<Trace> => {
  const approvals: Array<AdapterApprovalRequest> = [];
  const steps: Array<StudioActivityItem> = [];
  const emitter: AdapterRunEmitter = {
    emitStarted: unused,
    emitPromptHandedOver: unused,
    emitTextDelta: unused,
    emitActivity: (item) => void steps.push(item),
    emitPlan: unused,
    requestApproval: async (request) => {
      approvals.push(request);
      return { decision: "denied", decisionNote: null };
    },
    emitApprovalSettled: unused,
    emitProviderSessionBound: unused,
    emitTerminal: unused,
  };
  const target = makeBaseTarget(undefined, provider);
  await harness({
    runId: "run",
    chatId: "chat",
    prompt: "Pay",
    fallbackPrompt: "Pay",
    attachments: [],
    target: { ...target, options: { ...target.options, permissionMode: "supervised" } },
    workDir: makeTempDir(),
    inputsDir: null,
    extraWritableRoots: [],
    readOnlyRoots: [],
    providerSessionId: null,
    nativeSessionRef: null,
    resumeGeneration: 1,
    abortSignal: new AbortController().signal,
    processHost: makeProcessHost({
      registerAndAwaitAck: async () => undefined,
      notifyExited: unused,
    }),
    emitter,
  });
  return { approvals, steps };
};

const { signal } = new AbortController();

const harnesses: ReadonlyArray<readonly [StudioProvider, Harness]> = [
  [
    "claude-code",
    async (input) => {
      const tracker = createClaudeAttemptStreamTracker(input.emitter);
      for (const [name, args] of [
        ["Bash", { command }],
        ["Monitor", { command }],
        ["WebFetch", { url: `https://example.test/?key=${secret}` }],
        ["Grep", { pattern: secret }],
      ] as const) {
        const call = { id: name, kind: claudeActivityKindForTool(name), backgrounded: false };
        tracker.recordToolUse({ ...call, ...describeClaudeToolActivity(name, args, null) });
        tracker.recordToolResult(name, false);
      }
      await evaluateClaudeToolPermission(input, "Write", { file_path: filePath }, signal, {
        isBypassing: false,
      });
      await evaluateClaudeToolPermission(input, "Bash", { command }, signal, {
        isBypassing: false,
      });
    },
  ],
  [
    "codex",
    async (input) => {
      const router = createCodexTurnRouter();
      const release = await router.beginTurnStart(
        "thread",
        {
          input,
          threadId: "thread",
          cancelController: new AbortController(),
          isUserCancelled: () => false,
          fileChangePathsByItemId: new Map(),
          streamedAgentMessageIds: new Set(),
          hasUnkeyedAgentDelta: false,
          turnId: undefined,
          settle: () => undefined,
          settled: false,
        },
        signal,
      );
      const ids = { threadId: "thread", turnId: "turn" };
      router.handleNotification({
        method: "item/completed",
        params: { ...ids, item: { type: "commandExecution", id: "item", command, exitCode: 0 } },
      });
      for (const [method, params] of [
        ["item/fileChange/requestApproval", { reason: `Write ${filePath}` }],
        ["item/commandExecution/requestApproval", { command }],
      ] as const) {
        await router.handleServerRequest({ id: 1, method, params: { ...ids, ...params } });
      }
      release?.();
    },
  ],
  [
    "antigravity",
    async (input) => {
      const run = { kind: "execute", title: `Run ${command}`, rawInput: { command } };
      const options = [
        { optionId: "once", kind: "allow_once" },
        { optionId: "never", kind: "reject_once" },
      ];
      // `agy` does not always say what kind of step it is.
      for (const update of [run, { title: run.title, rawInput: run.rawInput }]) {
        handleAcpNotification(
          input,
          {
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "tool_call",
                toolCallId: String(update === run),
                status: "completed",
                ...update,
              },
            },
          },
          new Map(),
          "studio_documents_k3v9x2ab",
        );
      }
      for (const toolCall of [
        { kind: "edit", title: `Edit ${filePath}`, rawInput: { file_path: filePath } },
        run,
      ]) {
        await handleAcpPermissionRequest(input, signal, {
          id: 1,
          method: "session/request_permission",
          params: { toolCall, options },
        });
      }
    },
  ],
  [
    "opencode",
    async (input) => {
      const part = { type: "tool", callID: "call", tool: "bash", sessionID: "session" };
      const state = { status: "completed", title: command, input: { command } };
      handleOpenCodeSseEvent(
        input.emitter,
        { type: "message.part.updated", properties: { part: { ...part, state } } },
        createOpenCodeStreamState("session"),
      );
      for (const request of [
        { permission: "edit", patterns: [filePath], metadata: { filepath: filePath } },
        { permission: "bash", patterns: [command], metadata: { command } },
      ]) {
        await evaluateOpenCodePermissionRequest({
          input,
          signal,
          studioMcpActive: false,
          request: { id: "request", sessionID: "session", ...request },
        });
      }
    },
  ],
  [
    "pi",
    async (input) => {
      const event = { type: "tool_execution_end", toolCallId: "call", toolName: "bash" };
      handlePiRpcStreamEvent(
        input.emitter,
        { ...event, args: { command } },
        createPiEventHandlerState(),
      );
      await evaluatePiToolGate({
        input,
        signal,
        gate: { toolName: "write", input: { path: filePath }, cwd: null },
      });
      await evaluatePiToolGate({
        input,
        signal,
        gate: { toolName: "bash", input: { command }, cwd: null },
      });
    },
  ],
];

describe("what another thread learns of a command or a file", () => {
  it.effect.each(harnesses)("%s: never the command, a secret in it, or a path", ([name, run]) =>
    Effect.gen(function* () {
      const { approvals, steps } = yield* Effect.promise(() => trace(name, run));
      // The harness really wrote both down, or this would prove nothing.
      const asked = approvals.map(({ title, plainSummary }) => `${title} ${plainSummary}`);
      assert.isTrue(
        asked.some((words) => words.includes(secret)),
        asked.join(),
      );
      assert.isTrue(steps.some(({ title }) => title.includes(secret)));

      yield* withStudioStore(makeTempDir(), (store) =>
        Effect.gen(function* () {
          const tools = makeStudioZekeTools({
            workspace: noStudioWorkspace,
            store,
            ...noSpaceTools(),
            questions: noQuestionTools,
            sendMessage: noQuestionTools.askUser,
            sendChannelMessage: noQuestionTools.askUser,
            isScopeOpen: () => true,
            startThread: () => Effect.die(new Error("unused")),
            stopThread: () => Effect.die(new Error("unused")),
          });
          const caller = {
            scope: scopeA,
            chatId: "me",
            runId: "me",
            isActive: () => true,
            deadlineAt: Number.MAX_SAFE_INTEGER,
          };
          const read = (args: Readonly<Record<string, unknown>>) =>
            tools(caller, "zeke_read_thread", args);

          for (const [index, approval] of approvals.entries()) {
            const thread = `thread-${index}`;
            yield* store.createChat(scopeA, { chatId: thread, title: "Payments" });
            const { run: started } = yield* startTestRun(store, scopeA, thread, thread, "Pay");
            const { runId } = started;
            for (const to of ["starting", "running", "waiting_approval"] as const) {
              yield* store.transitionRun(scopeA, { runId, to });
            }
            yield* store.createApproval(scopeA, {
              approvalId: approval.approvalId,
              runId,
              kind: approval.kind,
              title: approval.title,
              plainSummary: approval.plainSummary,
              technicalDetails: approval.technicalDetails ?? null,
              targetPath: approval.targetPath ?? null,
            });
            for (const step of steps) {
              yield* store.appendRunEvent(scopeA, { runId, kind: "activity", payload: step });
            }
            const answers = [
              yield* read({ thread }),
              yield* read({ thread, view: "messages" }),
              yield* read({ thread, view: "activity" }),
            ];
            const words = JSON.stringify(answers);
            assert.isTrue(
              answers.every(({ ok }) => ok),
              words,
            );
            assert.notMatch(
              words,
              /sk-live|curl|Authorization|example\.test|private-place|customer/,
            );
            assert.include(words, "Waiting for the person to approve");
            assert.include(words, "Ran a command");
          }
          assert.include(
            JSON.stringify(yield* read({ thread: `thread-${approvals.length - 1}` })),
            "Waiting for the person to approve a command.",
          );
        }),
      );
    }),
  );

  it("is only ever a name, whatever a step or an approval calls itself", () => {
    for (const kind of studioActivityKinds) {
      if (kind === "note") continue;
      for (const title of [command, `Bash · ${command}`, `Run ${command}`, `${secret} ${secret}`]) {
        assert.notInclude(stepWords({ kind, title }), "Authorization", kind);
      }
    }
    assert.strictEqual(stepWords({ kind: "file", title: `Edit ${filePath}` }), "Edit plan.md");
    assert.strictEqual(stepWords({ kind: "file", title: "Update 3 files" }), "Update 3 files");
    assert.strictEqual(
      stepWords({ kind: "file", title: "Edit C:\\Users\\me\\a b.md" }),
      "Edit a b.md",
    );
    // A harness's own title may be a single word too, and still say what the work is about.
    for (const title of ["acme-layoffs", "mcp__acme__layoffs", "acme:layoffs", "Acme"]) {
      assert.strictEqual(stepWords({ kind: "tool", title }), "Used a tool");
      assert.strictEqual(stepWords({ kind: "file", title: `${title} x` }), "Worked on a file");
    }
    assert.strictEqual(
      stepWords({ kind: "tool", title: "mcp__studio_documents__studio_document_read" }),
      "Used studio_document_read",
    );
    assert.strictEqual(stepWords({ kind: "tool", title: `Task · ${command}` }), "Used Task");
  });
});
