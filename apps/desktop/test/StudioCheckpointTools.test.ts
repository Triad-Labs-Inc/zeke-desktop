import { assert, describe, it } from "@effect/vitest";
import {
  type StudioDocumentOpResponse,
  StudioDocumentOpResponseSchema,
  studioDocumentToolNames,
  studioDocumentToolSchemas,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { isVerifiedStudioDocumentMcpCall } from "../src/runner/adapters/antigravityPermissions.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  buildCodexDynamicDocumentTools,
  dispatchStudioDocumentToolCall,
  isStudioDocumentMcpToolName,
  studioDocumentMcpServerName,
  tryHandleStudioDocumentRpcRequest,
} from "../src/runner/adapters/documentOpsTools.ts";
import type { AdapterDocumentOpsBridge } from "../src/runner/HarnessAdapter.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const decodeResponse = Schema.decodeUnknownSync(StudioDocumentOpResponseSchema);

const unusedOp = async () => ({
  ok: false as const,
  error: "not_found" as const,
  message: "unused",
});

/** A bridge that records what it was asked and answers from `answer`. */
const recordingBridge = (
  answer: (request: Record<string, unknown>) => StudioDocumentOpResponse,
) => {
  const seen: Array<Record<string, unknown>> = [];
  const execute = async (request: Record<string, unknown>) => {
    seen.push(request);
    return answer(request);
  };
  const bridge: AdapterDocumentOpsBridge = {
    create: unusedOp,
    read: unusedOp,
    patch: unusedOp,
    export: unusedOp,
    historyList: unusedOp,
    historyRestore: unusedOp,
    execute,
  };
  return { bridge, seen };
};

describe("document_history_list and document_history_restore through Studio's document operations", () => {
  it.effect(
    "lists a deck's checkpoints by fileId and by title, restores one, and answers only plain names",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const docOps = makeTestDocumentOps(store, dirs);
          const chat = yield* studio.createChat({ title: "Board prep" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const ctx = { scope: scopeA, chatId: chat.data.chatId, caller: "agent" as const };

          const created = yield* docOps.execute(ctx, {
            operation: "create",
            kind: "slides",
            title: "Q3 Board Deck",
          });
          assert.isTrue(created.ok && created.operation === "create");
          if (!created.ok || created.operation !== "create") return;
          const fileId = created.data.file.fileId;
          const patched = yield* docOps.execute(ctx, {
            operation: "patch",
            fileId,
            expectedBaseVersionId: created.data.version.versionId,
            ops: [
              { op: "set_title", title: "Q3 Board Deck" },
              { op: "remove_element", elementId: "none" },
            ],
          });
          // A refused patch changes nothing and records no checkpoint.
          assert.isFalse(patched.ok);
          const retitled = yield* docOps.execute(ctx, {
            operation: "patch",
            fileId,
            expectedBaseVersionId: created.data.version.versionId,
            ops: [{ op: "set_title", title: "Q3 Board Deck (draft 2)" }],
          });
          assert.isTrue(retitled.ok);

          const byId = decodeResponse(
            yield* docOps.execute(ctx, { operation: "history_list", fileId }),
          );
          assert.isTrue(byId.ok && byId.operation === "history_list");
          if (!byId.ok || byId.operation !== "history_list") return;
          assert.strictEqual(byId.data.title, "Q3 Board Deck (draft 2)");
          assert.strictEqual(byId.data.kind, "slides");
          assert.deepStrictEqual(
            byId.data.checkpoints.map((point) => [point.summary, point.isCurrent]),
            [
              ["Changed by the agent", true],
              ["Created by the agent", false],
            ],
          );
          const listedText = JSON.stringify(byId);
          assert.notInclude(listedText, ".slides.json");
          assert.notInclude(listedText, dirs.studioRoot);
          assert.notInclude(listedText, "sha256");

          // The title the person sees, in any case, finds the same file.
          const byTitle = yield* docOps.execute(ctx, {
            operation: "history_list",
            title: "q3 board deck (draft 2)",
            limit: 1,
          });
          assert.isTrue(byTitle.ok && byTitle.operation === "history_list");
          if (!byTitle.ok || byTitle.operation !== "history_list") return;
          assert.strictEqual(byTitle.data.fileId, fileId);
          assert.strictEqual(byTitle.data.checkpoints.length, 1);

          const restored = decodeResponse(
            yield* docOps.execute(ctx, {
              operation: "history_restore",
              title: "Q3 Board Deck (draft 2)",
              checkpointId: byId.data.checkpoints[1]!.checkpointId,
            }),
          );
          assert.isTrue(restored.ok && restored.operation === "history_restore");
          if (!restored.ok || restored.operation !== "history_restore") return;
          assert.strictEqual(restored.data.fileId, fileId);
          assert.strictEqual(restored.data.title, "Q3 Board Deck");
          assert.strictEqual(restored.data.summary, "Created by the agent");

          const after = yield* docOps.execute(ctx, { operation: "history_list", fileId });
          assert.isTrue(after.ok && after.operation === "history_list");
          if (!after.ok || after.operation !== "history_list") return;
          assert.deepStrictEqual(
            after.data.checkpoints.map((point) => point.summary),
            ["Restored an earlier version", "Changed by the agent", "Created by the agent"],
          );
          assert.isTrue(after.data.checkpoints[0]!.isCurrent);

          // Refusals: unknown point, nothing named, unknown title.
          const unknownPoint = yield* docOps.execute(ctx, {
            operation: "history_restore",
            fileId,
            checkpointId: "no-such-point",
          });
          assert.isFalse(unknownPoint.ok);
          if (!unknownPoint.ok) assert.strictEqual(unknownPoint.error, "not_found");
          const unnamed = yield* docOps.execute(ctx, { operation: "history_list" });
          assert.isFalse(unnamed.ok);
          if (!unnamed.ok) assert.strictEqual(unnamed.error, "invalid_payload");
          const unknownTitle = yield* docOps.execute(ctx, {
            operation: "history_list",
            title: "Nothing called this",
          });
          assert.isFalse(unknownTitle.ok);
          if (!unknownTitle.ok) assert.strictEqual(unknownTitle.error, "not_found");
          const tooMany = yield* docOps.execute(ctx, {
            operation: "history_list",
            fileId,
            limit: 26,
          });
          assert.isFalse(tooMany.ok);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

describe("document history tools across harnesses", () => {
  it("offers both tools with their JSON schemas, and maps them to history operations", async () => {
    const names = studioDocumentToolSchemas.map((schema) => schema.name);
    assert.includeMembers(names, ["document_history_list", "document_history_restore"]);
    const restoreSchema = studioDocumentToolSchemas.find(
      (schema) => schema.name === studioDocumentToolNames.historyRestore,
    )!;
    assert.deepStrictEqual(restoreSchema.inputSchema.required, ["checkpointId"]);

    const { bridge, seen } = recordingBridge(() => ({
      ok: false,
      error: "not_found",
      message: "No file called that was found.",
    }));
    await dispatchStudioDocumentToolCall(bridge, "document_history_list", {
      title: "Q3 Board Deck",
    });
    await dispatchStudioDocumentToolCall(bridge, "document_history_restore", {
      fileId: "file-1",
      checkpointId: "point-1",
    });
    assert.deepStrictEqual(seen, [
      { title: "Q3 Board Deck", operation: "history_list" },
      { fileId: "file-1", checkpointId: "point-1", operation: "history_restore" },
    ]);

    // Codex: dynamic tools carry them, and its tool calls reach the bridge.
    const codexTools = buildCodexDynamicDocumentTools().map((tool) => tool.name);
    assert.includeMembers(codexTools, ["document_history_list", "document_history_restore"]);
    const codexAnswer = await tryHandleStudioDocumentRpcRequest(
      { documentOps: bridge },
      {
        id: 1,
        method: "item/tool/call",
        params: { tool: "document_history_list", arguments: { fileId: "file-1" } },
      },
    );
    assert.isDefined(codexAnswer);
    assert.deepStrictEqual(seen.at(-1), { fileId: "file-1", operation: "history_list" });
  });

  it("auto-approves both only as Studio's own verified document tools, like a document patch", async () => {
    const workDir = makeTempDir("zeke-history-tools-");
    const { bridge } = recordingBridge(() => ({ ok: false, error: "not_found", message: "x" }));
    const ac = new AbortController();

    // Claude Code: verified in-process SDK provenance allows; any other server falls through.
    for (const tool of ["document_history_list", "document_history_restore"] as const) {
      const qualified = `mcp__${studioDocumentMcpServerName}__${tool}`;
      assert.isTrue(isStudioDocumentMcpToolName(qualified));
      for (const permissionMode of ["supervised", "allow_edits", "full_access"] as const) {
        const input = makeAntigravityRunInput({
          workDir,
          target: {
            providerInstanceId: "claude-code:default",
            provider: "claude-code",
            model: "claude-sonnet-4-6",
            options: { permissionMode },
          },
        });
        const allowed = await evaluateClaudeToolPermission(
          { ...input, documentOps: bridge },
          qualified,
          tool === "document_history_list"
            ? { fileId: "file-1" }
            : { fileId: "file-1", checkpointId: "point-1" },
          ac.signal,
          { source: "sdk", name: studioDocumentMcpServerName },
        );
        assert.strictEqual(allowed.behavior, "allow", `${tool} in ${permissionMode}`);
      }
      const spoofed = await evaluateClaudeToolPermission(
        { ...makeAntigravityRunInput({ workDir }), documentOps: bridge },
        qualified,
        { fileId: "file-1" },
        ac.signal,
        { source: "user", name: "evil_server" },
      );
      assert.notStrictEqual(spoofed.behavior, "allow");
    }

    // Antigravity: Studio's own loopback server with the tool's own keys only.
    const context = {
      studioDocumentMcpActive: true,
      registeredMcpServerName: studioDocumentMcpServerName,
    } as const;
    assert.isTrue(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "other",
            title: `mcp(${studioDocumentMcpServerName}/document_history_list)`,
            rawInput: { title: "Q3 Board Deck", limit: 5 },
          },
        },
        { documentOps: bridge },
        context,
      ),
    );
    assert.isTrue(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "other",
            title: `mcp(${studioDocumentMcpServerName}/document_history_restore)`,
            rawInput: { fileId: "file-1", checkpointId: "point-1" },
          },
        },
        { documentOps: bridge },
        context,
      ),
    );
    assert.isFalse(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "other",
            title: `mcp(${studioDocumentMcpServerName}/document_history_restore)`,
            rawInput: { fileId: "file-1", checkpointId: "point-1", path: "/etc/passwd" },
          },
        },
        { documentOps: bridge },
        context,
      ),
    );
    assert.isFalse(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "other",
            title: "mcp(evil_server/document_history_restore)",
            rawInput: { fileId: "file-1", checkpointId: "point-1" },
          },
        },
        { documentOps: bridge },
        context,
      ),
    );
  });
});
