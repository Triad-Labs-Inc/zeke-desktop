import { assert, describe, it } from "@effect/vitest";
import {
  computeStudioChartLayout,
  type StudioChartSpec,
  StudioDocumentEnvelopeSchema,
  type StudioDocumentOpResponse,
  StudioDocumentOpResponseSchema,
  studioDocumentToolNames,
  studioDocumentToolSchemas,
  studioMaxDocumentCharts,
  studioMaxDocumentPatchOps,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import {
  makeStudioDocumentSdkMcpServer,
  studioDocumentMcpServerName,
} from "../src/runner/adapters/documentOpsTools.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunEmitter, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { type StudioCreateDocumentIpcRequest, StudioIpcChannel } from "../src/studioIpc.ts";
import { makeMockAcpServer, makeReadyAntigravityDeps } from "./studioAntigravityTestHelpers.ts";
import { makeMockCodexRpcServer, makeReadyCodexDeps } from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const sampleChartSpec: StudioChartSpec = {
  id: "q-revenue",
  kind: "column",
  title: "Quarterly Revenue",
  categories: ["Q1", "Q2", "Q3", "Q4"],
  series: [
    { id: "actual", name: "Actual", values: [120, 185, 210, 260] },
    { id: "plan", name: "Plan", values: [110, 170, 195, 245] },
  ],
  valueAxis: { format: "currency", unit: "$" },
  legendPosition: "bottom",
  showDataLabels: true,
};

const initialDocElements = [
  { id: "el-title", kind: "text" as const, content: "Executive Summary", props: { slide: 1 } },
  { id: "el-body", kind: "text" as const, content: "Unchanged paragraph", props: { slide: 1 } },
];

const buildWorkflowSteps = (harnessName: string): ReadonlyArray<Record<string, unknown>> => [
  {
    operation: "create",
    kind: "slides",
    title: `Q4 Deck (${harnessName})`,
    initialDocument: {
      schemaVersion: 1,
      kind: "slides",
      docId: `deck-${harnessName}`,
      title: `Q4 Deck (${harnessName})`,
      elements: initialDocElements,
      assets: [],
      charts: [sampleChartSpec],
      metadata: { authorHarness: harnessName },
    },
  },
  { operation: "read", fileId: "$lastFileId" },
  {
    operation: "patch",
    fileId: "$lastFileId",
    expectedBaseVersionId: "$lastVersionId",
    expectedBaseVersionNumber: "$lastVersionNumber",
    ops: [
      { op: "set_title", title: `Q4 Deck Updated (${harnessName})` },
      {
        op: "upsert_element",
        element: {
          id: "el-title",
          kind: "text",
          content: `Updated by ${harnessName}`,
          props: { slide: 1 },
        },
      },
      { op: "reorder_elements", elementIds: ["el-body", "el-title"] },
    ],
  },
  { operation: "export", fileId: "$lastFileId", format: "json" },
  { operation: "export", fileId: "$lastFileId", format: "svg", chartId: "q-revenue" },
  { operation: "export", fileId: "$lastFileId", format: "pptx" },
];

const substituteStepVars = (
  step: Record<string, unknown>,
  state: { fileId?: string; versionId?: string; versionNumber?: number },
): Record<string, unknown> => {
  const next: Record<string, unknown> = { ...step };
  if (next.fileId === "$lastFileId" && state.fileId !== undefined) {
    next.fileId = state.fileId;
  }
  if (next.expectedBaseVersionId === "$lastVersionId" && state.versionId !== undefined) {
    next.expectedBaseVersionId = state.versionId;
  }
  if (
    next.expectedBaseVersionNumber === "$lastVersionNumber" &&
    state.versionNumber !== undefined
  ) {
    next.expectedBaseVersionNumber = state.versionNumber;
  }
  return next;
};

const assertWorkflowResponses = (
  harnessName: string,
  responses: ReadonlyArray<StudioDocumentOpResponse>,
) => {
  assert.strictEqual(responses.length, 6, `${harnessName}: expected 6 workflow step results`);
  const [created, readRes, patched, jsonExport, svgExport, pptxExport] = responses;

  assert.isTrue(created?.ok && created.operation === "create");
  if (!created?.ok || created.operation !== "create") return;
  assert.strictEqual(created.data.version.versionNumber, 1);

  assert.isTrue(readRes?.ok && readRes.operation === "read");
  if (!readRes?.ok || readRes.operation !== "read") return;
  assert.strictEqual(readRes.data.document.title, `Q4 Deck (${harnessName})`);
  assert.strictEqual(readRes.data.document.elements.length, 2);

  assert.isTrue(patched?.ok && patched.operation === "patch");
  if (!patched?.ok || patched.operation !== "patch") return;
  assert.strictEqual(patched.data.previousVersionNumber, 1);
  assert.strictEqual(patched.data.version.versionNumber, 2);
  assert.strictEqual(patched.data.document.title, `Q4 Deck Updated (${harnessName})`);
  assert.deepStrictEqual(
    patched.data.document.elements.map((e) => e.id),
    ["el-body", "el-title"],
  );
  // Untouched element `el-body` remains byte-identical after patching `el-title`.
  assert.strictEqual(
    JSON.stringify(patched.data.document.elements[0]),
    JSON.stringify(initialDocElements[1]),
  );

  assert.isTrue(jsonExport?.ok && jsonExport.operation === "export");
  if (!jsonExport?.ok || jsonExport.operation !== "export") return;
  assert.strictEqual(jsonExport.data.mimeType, "application/json");
  assert.include(jsonExport.data.contentUtf8 ?? "", `Updated by ${harnessName}`);

  assert.isTrue(svgExport?.ok && svgExport.operation === "export");
  if (!svgExport?.ok || svgExport.operation !== "export") return;
  assert.strictEqual(svgExport.data.mimeType, "image/svg+xml");
  assert.include(svgExport.data.contentUtf8 ?? "", `data-chart-id="q-revenue"`);
  assert.include(svgExport.data.contentUtf8 ?? "", `data-value="260"`);

  assert.isFalse(pptxExport?.ok);
  if (pptxExport !== undefined && !pptxExport.ok) {
    assert.strictEqual(pptxExport.error, "unsupported_format");
  }
};

const decodeDocOpResponse = Schema.decodeUnknownSync(StudioDocumentOpResponseSchema);
const decodeDocOpResponses = Schema.decodeUnknownSync(Schema.Array(StudioDocumentOpResponseSchema));
const decodeDocEnvelope = Schema.decodeUnknownSync(StudioDocumentEnvelopeSchema);

const toolNameForOperation = (op: unknown): string => {
  if (op === "create") return studioDocumentToolNames.create;
  if (op === "read") return studioDocumentToolNames.read;
  if (op === "patch") return studioDocumentToolNames.patch;
  return studioDocumentToolNames.export;
};

const extractDataValues = (markup: string): ReadonlyArray<string> =>
  Array.from(markup.matchAll(/data-value="([^"]+)"/g), (m) => m[1]!);

const runWorkflowWithAdapters = (
  adapters: ReadonlyArray<HarnessAdapter>,
  provider: "claude-code" | "codex" | "antigravity",
  model: string,
  harnessName: string,
  extra?: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const harness = makeStudioHarness({ adapters: () => adapters });
    yield* Effect.gen(function* () {
      const studio = yield* Studio;
      const createdChat = yield* studio.createChat({ title: `Chat ${harnessName}` });
      assert.isTrue(createdChat.ok);
      if (!createdChat.ok) return;
      const chatId = createdChat.data.chatId;

      const started = yield* studio.startRun({
        chatId,
        clientRequestId: `req-${harnessName}`,
        prompt: `Run shared document workflow via ${harnessName}`,
        target: makeBaseTarget(extra, provider, model),
      });
      assert.isTrue(started.ok);
      if (!started.ok) return;

      yield* waitForEffect(() =>
        studio
          .getChatPage(chatId)
          .pipe(
            Effect.map(
              (ans) =>
                ans.ok &&
                ans.data.runs.some(
                  (r) =>
                    r.runId === started.data.run.runId &&
                    (r.status === "completed" ||
                      r.status === "failed" ||
                      r.status === "cancelled" ||
                      r.status === "interrupted"),
                ),
            ),
          ),
      );

      const page = yield* studio.getChatPage(chatId);
      assert.isTrue(page.ok);
      if (!page.ok) return;
      const finishedRun = page.data.runs.find((r) => r.runId === started.data.run.runId);
      assert.strictEqual(
        finishedRun?.status,
        "completed",
        `${harnessName} run ended with ${finishedRun?.status} (${finishedRun?.errorCode}: ${finishedRun?.errorMessage})`,
      );
      const assistantMsg = page.data.messages.find((m) => m.role === "assistant");
      assert.isDefined(assistantMsg);
      if (assistantMsg === undefined) return;
      const parsed = decodeDocOpResponses(JSON.parse(assistantMsg.content));
      assertWorkflowResponses(harnessName, parsed);

      // Verify document is durably stored in the workspace's Studio library with 2 versions.
      const files = yield* studio.listLibraryFiles();
      assert.isTrue(files.ok);
      if (!files.ok) return;
      assert.strictEqual(files.data.length, 1);
      const versions = yield* studio.listLibraryFileVersions({
        fileId: files.data[0]!.fileId,
      });
      assert.isTrue(versions.ok);
      if (!versions.ok) return;
      assert.strictEqual(versions.data.length, 2);
      assert.strictEqual(versions.data[0]!.versionNumber, 2);
    }).pipe(Effect.provide(harness.layer));
  });

describe("Studio Shared Document Operations & Chart Data (#385)", () => {
  it.effect(
    "runs the exact same create -> read -> patch -> export workflow across claude-code, codex, antigravity, and fake harnesses through the real runner/supervisor/Main bridge",
    () =>
      Effect.gen(function* () {
        let claudeObservedToolNames: ReadonlyArray<string> = [];

        const claudeAdapter = makeClaudeCodeAdapter({
          discoveryDeps: makeReadyClaudeDiscoveryDeps("claude-sonnet-4-6"),
          queryRunner: ({ documentOps, documentToolSchemas }) => {
            claudeObservedToolNames = (documentToolSchemas ?? []).map((t) => t.name);
            return (async function* () {
              const results: Array<StudioDocumentOpResponse> = [];
              const state: { fileId?: string; versionId?: string; versionNumber?: number } = {};
              for (const rawStep of buildWorkflowSteps("claude-code")) {
                const res = await documentOps!.execute(substituteStepVars(rawStep, state));
                results.push(res);
                if (res.ok && res.operation !== "export") {
                  state.fileId = res.data.file.fileId;
                  state.versionId = res.data.version.versionId;
                  state.versionNumber = res.data.version.versionNumber;
                }
              }
              yield { type: "system", subtype: "init", session_id: "claude-sess-doc-1" };
              yield {
                type: "assistant",
                message: { content: [{ type: "text", text: JSON.stringify(results) }] },
              };
              yield { type: "result", subtype: "success" };
            })();
          },
        });

        const codexAdapter = makeCodexAdapter({
          discoveryDeps: makeReadyCodexDeps(),
          spawnServer: async () => {
            const steps = buildWorkflowSteps("codex");
            let stepIdx = 0;
            const state: { fileId?: string; versionId?: string; versionNumber?: number } = {};
            const results: Array<StudioDocumentOpResponse> = [];
            let activeThreadId = "thr-doc-1";
            let activeTurnId = "turn-doc-1";

            const sendNextStep = (send: (payload: Record<string, unknown>) => void) => {
              if (stepIdx >= steps.length) {
                send({
                  jsonrpc: "2.0",
                  method: "item/completed",
                  params: {
                    threadId: activeThreadId,
                    turnId: activeTurnId,
                    item: { id: "msg-1", type: "agentMessage", text: JSON.stringify(results) },
                  },
                });
                send({
                  jsonrpc: "2.0",
                  method: "turn/completed",
                  params: {
                    threadId: activeThreadId,
                    turnId: activeTurnId,
                    turn: { id: activeTurnId, status: "completed" },
                  },
                });
                return;
              }
              const step = substituteStepVars(steps[stepIdx]!, state);
              const toolName = toolNameForOperation(step.operation);
              const { operation: _ignored, ...toolArgs } = step;
              const reqId = `codex-doc-${stepIdx}`;
              stepIdx += 1;
              send({
                jsonrpc: "2.0",
                id: reqId,
                method: "item/tool/call",
                params: {
                  threadId: activeThreadId,
                  turnId: activeTurnId,
                  tool: toolName,
                  arguments: toolArgs,
                },
              });
            };

            const mock = makeMockCodexRpcServer((msg, send) => {
              if (typeof msg.method === "string") {
                if (msg.method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: activeThreadId } } });
                } else if (msg.method === "turn/start") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurnId } } });
                  sendNextStep(send);
                }
                return;
              }
              if (typeof msg.id === "string" && msg.id.startsWith("codex-doc-")) {
                const res = decodeDocOpResponse(msg.result);
                results.push(res);
                if (res.ok && res.operation !== "export") {
                  state.fileId = res.data.file.fileId;
                  state.versionId = res.data.version.versionId;
                  state.versionNumber = res.data.version.versionNumber;
                }
                sendNextStep(send);
              }
            });
            return { stdin: mock.stdin, stdout: mock.stdout, terminate: mock.terminate };
          },
        });

        const antigravityAdapter = makeAntigravityAdapter({
          discoveryDeps: makeReadyAntigravityDeps(),
          spawnAcp: async () => {
            const steps = buildWorkflowSteps("antigravity");
            let stepIdx = 0;
            const state: { fileId?: string; versionId?: string; versionNumber?: number } = {};
            const results: Array<StudioDocumentOpResponse> = [];
            let promptReqId: unknown;
            const sessionId = "acp-sess-doc-1";

            const sendNextStep = (send: (payload: Record<string, unknown>) => void) => {
              if (stepIdx >= steps.length) {
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: JSON.stringify(results) },
                    },
                  },
                });
                send({ jsonrpc: "2.0", id: promptReqId, result: { stopReason: "end_turn" } });
                return;
              }
              const step = substituteStepVars(steps[stepIdx]!, state);
              const toolName = toolNameForOperation(step.operation);
              const { operation: _ignored, ...toolArgs } = step;
              const reqId = `acp-doc-${stepIdx}`;
              stepIdx += 1;
              send({
                jsonrpc: "2.0",
                id: reqId,
                method: "tools/call",
                params: { sessionId, name: toolName, arguments: toolArgs },
              });
            };

            const mock = makeMockAcpServer((msg, send) => {
              if (typeof msg.method === "string") {
                if (msg.method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
                } else if (msg.method === "session/new") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
                } else if (msg.method === "session/set_mode") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/prompt") {
                  promptReqId = msg.id;
                  sendNextStep(send);
                }
                return;
              }
              if (typeof msg.id === "string" && msg.id.startsWith("acp-doc-")) {
                const res = decodeDocOpResponse(msg.result);
                results.push(res);
                if (res.ok && res.operation !== "export") {
                  state.fileId = res.data.file.fileId;
                  state.versionId = res.data.version.versionId;
                  state.versionNumber = res.data.version.versionNumber;
                }
                sendNextStep(send);
              }
            });
            return { stdin: mock.stdin, stdout: mock.stdout, terminate: mock.terminate };
          },
        });

        // 1. claude-code
        yield* runWorkflowWithAdapters(
          [claudeAdapter, codexAdapter, antigravityAdapter],
          "claude-code",
          "claude-sonnet-4-6",
          "claude-code",
        );
        assert.deepStrictEqual(
          claudeObservedToolNames,
          studioDocumentToolSchemas.map((s) => s.name),
        );

        // 2. codex
        yield* runWorkflowWithAdapters(
          [claudeAdapter, codexAdapter, antigravityAdapter],
          "codex",
          "gpt-6.3-astra",
          "codex",
        );

        // 3. antigravity
        yield* runWorkflowWithAdapters(
          [claudeAdapter, codexAdapter, antigravityAdapter],
          "antigravity",
          "gemini-3.1-pro",
          "antigravity",
        );

        // 4. fake
        yield* runWorkflowWithAdapters(
          [makeFakeAdapter({ provider: "claude-code" })],
          "claude-code",
          "fake-model-v1",
          "fake",
          {
            fakeScenario: "document_ops_workflow",
            documentOpsSteps: buildWorkflowSteps("fake"),
          },
        );
      }),
  );

  it.effect(
    "rejects stale base versions, malformed/oversized payloads, and unauthorized assets while strictly preserving the last good version in SQLite and on disk",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const externalDir = makeTempDir("zeke-doc-assets-");
        const scopeAImg = path.join(externalDir, "logo-a.png");
        const scopeBImg = path.join(externalDir, "logo-b.png");
        const deletedImg = path.join(externalDir, "deleted.png");
        writeFileSync(scopeAImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        writeFileSync(scopeBImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]));
        writeFileSync(deletedImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0c]));

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          // Import an authorized asset in scopeA and a second asset that we soft-delete.
          const impA = yield* studio.importAttachments({ chatId: null, filePaths: [scopeAImg] });
          assert.isTrue(impA.ok);
          if (!impA.ok) return;
          const validAssetFileId = impA.data[0]!.fileId!;

          const impDel = yield* studio.importAttachments({ chatId: null, filePaths: [deletedImg] });
          assert.isTrue(impDel.ok);
          if (!impDel.ok) return;
          const deletedAssetFileId = impDel.data[0]!.fileId!;
          yield* store.deleteLibraryFile(scopeA, deletedAssetFileId);

          // Switch to scopeB and import a cross-scope fileId.
          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const impB = yield* studio.importAttachments({ chatId: null, filePaths: [scopeBImg] });
          assert.isTrue(impB.ok);
          if (!impB.ok) return;
          const crossScopeFileId = impB.data[0]!.fileId!;

          // Switch back to scopeA.
          yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);

          // Create v1 document with a valid scoped asset and a chart.
          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "Financial Model",
            initialDocument: {
              schemaVersion: 1,
              kind: "sheets",
              docId: "fin-model-1",
              title: "Financial Model",
              elements: [
                { id: "cell-a1", kind: "cell_range", content: "Revenue" },
                { id: "img-logo", kind: "image", assetId: "logo-1" },
              ],
              assets: [
                { assetId: "logo-1", libraryFileId: validAssetFileId, mimeType: "image/png" },
              ],
              charts: [sampleChartSpec],
              metadata: { currency: "USD" },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          const v1Id = created.data.version.versionId;

          // Apply valid patch -> v2.
          const v2 = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v1Id,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Financial Model v2" }],
          });
          assert.isTrue(v2.ok);
          if (!v2.ok) return;
          assert.strictEqual(v2.data.version.versionNumber, 2);

          // Capture exact on-disk bytes and version rows of the last good version (v2).
          const currentPath = path.join(
            dirs.scopeDir(scopeA),
            ...v2.data.file.storagePath.split("/"),
          );
          const lastGoodBytes = readFileSync(currentPath, "utf8");
          const lastGoodVersionId = v2.data.version.versionId;

          const assertLastGoodPreserved = Effect.gen(function* () {
            const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
            assert.strictEqual(versions.length, 2);
            assert.strictEqual(versions[0]!.versionId, lastGoodVersionId);
            assert.strictEqual(versions[0]!.versionNumber, 2);
            assert.strictEqual(readFileSync(currentPath, "utf8"), lastGoodBytes);
          });

          // 1. Stale base version ID rejected with `version_conflict` + latestVersion metadata.
          const staleById = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: v1Id,
            ops: [{ op: "set_title", title: "Should Not Commit" }],
          });
          assert.isFalse(staleById.ok);
          if (!staleById.ok) {
            assert.strictEqual(staleById.error, "version_conflict");
            assert.deepStrictEqual(staleById.latestVersion, {
              versionId: lastGoodVersionId,
              versionNumber: 2,
            });
          }
          yield* assertLastGoodPreserved;

          // 2. Stale base version number rejected with `version_conflict`.
          const staleByNum = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Should Not Commit 2" }],
          });
          assert.isFalse(staleByNum.ok);
          if (!staleByNum.ok) {
            assert.strictEqual(staleByNum.error, "version_conflict");
          }
          yield* assertLastGoodPreserved;

          // 3. Missing base version rejected with `invalid_payload`.
          const missingBase = yield* studio.patchDocument({
            fileId,
            ops: [{ op: "set_title", title: "Missing Base" }],
          });
          assert.isFalse(missingBase.ok);
          if (!missingBase.ok) {
            assert.strictEqual(missingBase.error, "invalid_payload");
          }
          yield* assertLastGoodPreserved;

          // 4. Unauthorized asset references: host paths, traversal, URLs, data:, javascript:,
          //    cross-scope fileId, deleted fileId, and dangling assetId.
          const badAssetRefs = [
            "/etc/passwd",
            "../secret.png",
            "file:///etc/passwd",
            "https://evil.example/pixel.png",
            "http://evil.example/pixel.png",
            "data:image/png;base64,AAAA",
            "javascript:alert(1)",
            crossScopeFileId,
            deletedAssetFileId,
          ];
          for (const badRef of badAssetRefs) {
            const rejected = yield* studio.patchDocument({
              fileId,
              expectedBaseVersionId: lastGoodVersionId,
              ops: [
                {
                  op: "upsert_asset",
                  asset: { assetId: "bad-asset", libraryFileId: badRef },
                },
              ],
            });
            assert.isFalse(rejected.ok, `expected "${badRef}" to be rejected`);
            if (!rejected.ok) {
              assert.strictEqual(
                rejected.error,
                "unauthorized_asset",
                `expected unauthorized_asset for "${badRef}"`,
              );
            }
            yield* assertLastGoodPreserved;
          }

          // Dangling assetId referenced by an element.
          const danglingAsset = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: lastGoodVersionId,
            ops: [
              {
                op: "upsert_element",
                element: { id: "img-dangling", kind: "image", assetId: "does-not-exist" },
              },
            ],
          });
          assert.isFalse(danglingAsset.ok);
          if (!danglingAsset.ok) {
            assert.strictEqual(danglingAsset.error, "unauthorized_asset");
          }
          yield* assertLastGoodPreserved;

          // 5. Invalid element ID & duplicate IDs in create/patch.
          const invalidElemId = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: lastGoodVersionId,
            ops: [
              {
                op: "upsert_element",
                element: { id: "../bad/id", kind: "text", content: "nope" },
              },
            ],
          });
          assert.isFalse(invalidElemId.ok);
          if (!invalidElemId.ok) {
            assert.strictEqual(invalidElemId.error, "invalid_payload");
          }
          yield* assertLastGoodPreserved;

          const dupCreate = yield* studio.createDocument({
            kind: "slides",
            title: "Duplicate Elements",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "dup-doc",
              title: "Duplicate Elements",
              elements: [
                { id: "same-id", kind: "text", content: "A" },
                { id: "same-id", kind: "text", content: "B" },
              ],
              assets: [],
              charts: [],
              metadata: {},
            },
          });
          assert.isFalse(dupCreate.ok);
          if (!dupCreate.ok) {
            assert.strictEqual(dupCreate.error, "invalid_payload");
          }

          // 6. Oversized patch op list (> 200 ops) rejected with `limit_exceeded`.
          const tooManyOps = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: lastGoodVersionId,
            ops: Array.from({ length: studioMaxDocumentPatchOps + 1 }, (_, i) => ({
              op: "set_title" as const,
              title: `T-${i}`,
            })),
          });
          assert.isFalse(tooManyOps.ok);
          if (!tooManyOps.ok) {
            assert.strictEqual(tooManyOps.error, "limit_exceeded");
          }
          yield* assertLastGoodPreserved;

          // 7. IPC handler wiring & chart value consistency across JSON, layout, SVG, and <StudioChartSvg>.
          const ipcHandlers = yield* makeStudioIpcHandlers;
          const ipcExportJson = yield* ipcHandlers[StudioIpcChannel.exportStudioDocument]({
            fileId,
            format: "json",
          });
          assert.isTrue(ipcExportJson.ok);
          if (!ipcExportJson.ok) return;
          const exportedDoc = decodeDocEnvelope(JSON.parse(ipcExportJson.data.contentUtf8 ?? ""));
          const exportedChart = exportedDoc.charts[0]!;

          const ipcExportSvg = yield* ipcHandlers[StudioIpcChannel.exportStudioDocument]({
            fileId,
            format: "svg",
            chartId: exportedChart.id,
          });
          assert.isTrue(ipcExportSvg.ok);
          if (!ipcExportSvg.ok) return;

          const layout = computeStudioChartLayout(exportedChart, { width: 640, height: 360 });

          // Every non-null value matches identically across JSON, layout, and exported SVG.
          const expectedValues = layout.normalizedValues
            .filter((d) => d.value !== null)
            .map((d) => String(d.value));
          const svgValues = extractDataValues(ipcExportSvg.data.contentUtf8 ?? "");

          assert.deepStrictEqual(
            svgValues.toSorted((a, b) => a.localeCompare(b)),
            expectedValues.toSorted((a, b) => a.localeCompare(b)),
          );
          assert.include(
            ipcExportSvg.data.contentUtf8 ?? "",
            `data-chart-id="${exportedChart.id}"`,
          );

          // 8. Smuggled host paths, URLs, traversal, and undeclared asset IDs in props/metadata/body rejected.
          const smuggledCases: ReadonlyArray<StudioCreateDocumentIpcRequest> = [
            {
              kind: "slides",
              title: "Smuggled Prop URL",
              initialDocument: {
                schemaVersion: 1,
                kind: "slides",
                docId: "smuggle-1",
                title: "Smuggled Prop URL",
                elements: [
                  { id: "e1", kind: "text", props: { src: "https://evil.example/a.png" } },
                ],
                assets: [],
                charts: [],
                metadata: {},
              },
            },
            {
              kind: "slides",
              title: "Smuggled Host Path",
              initialDocument: {
                schemaVersion: 1,
                kind: "slides",
                docId: "smuggle-2",
                title: "Smuggled Host Path",
                elements: [{ id: "e1", kind: "text", props: { note: "/etc/passwd" } }],
                assets: [],
                charts: [],
                metadata: {},
              },
            },
            {
              kind: "slides",
              title: "Smuggled Body Asset",
              initialBody: { backgroundImage: "undeclared-asset", nested: { filePath: "../x" } },
            },
            {
              kind: "slides",
              title: "Smuggled CamelAndArray Refs",
              initialBody: { imageUrl: "undeclared-logo", assetIds: ["missing-a"] },
            },
            {
              kind: "slides",
              title: "Smuggled Snake Library Array",
              initialBody: { library_file_ids: [crossScopeFileId] },
            },
          ];
          for (const badReq of smuggledCases) {
            const res = yield* studio.createDocument(badReq);
            assert.isFalse(res.ok);
            if (!res.ok) {
              assert.strictEqual(res.error, "unauthorized_asset");
            }
          }

          // 9. Combined top-level + inline chart limit (> 64) and duplicate inline chart ID rejected.
          const inlineTooMany = yield* studio.createDocument({
            kind: "slides",
            title: "Too Many Inline Charts",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "inline-chart-limit",
              title: "Too Many Inline Charts",
              elements: Array.from({ length: studioMaxDocumentCharts + 1 }, (_, i) => ({
                id: `chart-el-${i}`,
                kind: "chart" as const,
                chart: { ...sampleChartSpec, id: `inline-${i}` },
              })),
              assets: [],
              charts: [],
              metadata: {},
            },
          });
          assert.isFalse(inlineTooMany.ok);
          if (!inlineTooMany.ok) {
            assert.strictEqual(inlineTooMany.error, "limit_exceeded");
          }

          const dupInline = yield* studio.createDocument({
            kind: "slides",
            title: "Dup Inline Chart",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "inline-chart-dup",
              title: "Dup Inline Chart",
              elements: [
                { id: "c1", kind: "chart", chart: { ...sampleChartSpec, id: "same-chart" } },
              ],
              assets: [],
              charts: [{ ...sampleChartSpec, id: "same-chart" }],
              metadata: {},
            },
          });
          assert.isFalse(dupInline.ok);
          if (!dupInline.ok) {
            assert.strictEqual(dupInline.error, "invalid_payload");
          }

          // 10. Symlinked library asset on disk rejected with `unauthorized_asset`.
          const outsideDir = makeTempDir("studio-symlink-outside");
          const outsideTarget = path.join(outsideDir, "secret-outside.png");
          writeFileSync(outsideTarget, "SECRET");
          const symLibPaths = dirs.libraryFilePaths(scopeA, validAssetFileId);
          const assetRow = yield* store.getLibraryFile(scopeA, validAssetFileId);
          assert.isDefined(assetRow);
          if (assetRow !== undefined) {
            const currentAssetAbs = path.join(
              symLibPaths.currentDir,
              path.posix.basename(assetRow.storagePath),
            );
            unlinkSync(currentAssetAbs);
            symlinkSync(outsideTarget, currentAssetAbs);
          }
          const symlinkDoc = yield* studio.createDocument({
            kind: "slides",
            title: "Symlinked Asset Doc",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "sym-doc",
              title: "Symlinked Asset Doc",
              elements: [{ id: "img-1", kind: "image", assetId: "a1" }],
              assets: [{ assetId: "a1", libraryFileId: validAssetFileId }],
              charts: [],
              metadata: {},
            },
          });
          assert.isFalse(symlinkDoc.ok);
          if (!symlinkDoc.ok) {
            assert.strictEqual(symlinkDoc.error, "unauthorized_asset");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("wires Claude Code SDK in-process MCP server (tools/list + tools/call) and permissions cleanly", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const bridge = {
      create: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      read: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      patch: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      export: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      execute: async (req: Record<string, unknown>): Promise<StudioDocumentOpResponse> => {
        calls.push(req);
        if (req.operation === "read") {
          return { ok: false, error: "not_found", message: "missing" };
        }
        return { ok: false, error: "invalid_payload", message: "validated" };
      },
    };
    const mcpServer = makeStudioDocumentSdkMcpServer(bridge, studioDocumentToolSchemas);
    assert.strictEqual(mcpServer.name, studioDocumentMcpServerName);
    const handlerMap: unknown = Reflect.get(mcpServer.instance.server, "_requestHandlers");
    assert.instanceOf(handlerMap, Map);
    if (!(handlerMap instanceof Map)) return;
    const listHandler: unknown = handlerMap.get("tools/list");
    const callHandler: unknown = handlerMap.get("tools/call");
    assert.strictEqual(typeof listHandler, "function");
    assert.strictEqual(typeof callHandler, "function");
    if (typeof listHandler !== "function" || typeof callHandler !== "function") return;

    const listRes: unknown = await Reflect.apply(listHandler, mcpServer.instance.server, [
      { method: "tools/list", params: {} },
    ]);
    const listTools = Schema.decodeUnknownSync(
      Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
    )(listRes);
    assert.deepStrictEqual(
      listTools.tools.map((t) => t.name),
      studioDocumentToolSchemas.map((s) => s.name),
    );

    const callRes: unknown = await Reflect.apply(callHandler, mcpServer.instance.server, [
      {
        method: "tools/call",
        params: { name: studioDocumentToolNames.read, arguments: { fileId: "doc-1" } },
      },
    ]);
    const parsedCall = Schema.decodeUnknownSync(
      Schema.Struct({
        content: Schema.Array(Schema.Struct({ text: Schema.String })),
        isError: Schema.Boolean,
      }),
    )(callRes);
    assert.isTrue(parsedCall.isError);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0], { fileId: "doc-1", operation: "read" });

    // Permission mediator allows verified in-process MCP document tools.
    const noopEmitter: AdapterRunEmitter = {
      emitStarted: () => {},
      emitTextDelta: () => {},
      emitActivity: () => {},
      emitPlan: () => {},
      requestApproval: async () => ({ decision: "denied", decisionNote: null }),
      emitApprovalSettled: () => {},
      emitProviderSessionBound: () => {},
      emitTerminal: () => {},
    };
    const host = makeProcessHost({ registerAndAwaitAck: async () => {}, notifyExited: () => {} });
    const permInput = {
      runId: "r1",
      chatId: "c1",
      target: makeBaseTarget({ provider: "claude-code" }),
      prompt: "hi",
      fallbackPrompt: null,
      attachments: [],
      workDir: makeTempDir("studio-claude-perm"),
      inputsDir: null,
      protectedRoots: [],
      nativeSessionRef: null,
      providerSessionId: null,
      resumeGeneration: 1,
      abortSignal: new AbortController().signal,
      emitter: noopEmitter,
      processHost: host,
      documentOps: bridge,
    };
    const perm = await evaluateClaudeToolPermission(
      permInput,
      `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.create}`,
      { kind: "slides", title: "Deck" },
      new AbortController().signal,
      { source: "sdk", name: studioDocumentMcpServerName },
    );
    assert.strictEqual(perm.behavior, "allow");

    // Spoofed non-SDK MCP server provenance must NOT auto-allow (routes to interactive approval -> denied).
    const spoofed = await evaluateClaudeToolPermission(
      permInput,
      `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.create}`,
      { kind: "slides", title: "Deck" },
      new AbortController().signal,
      { source: "managed", name: studioDocumentMcpServerName },
    );
    assert.strictEqual(spoofed.behavior, "deny");
  });
});
