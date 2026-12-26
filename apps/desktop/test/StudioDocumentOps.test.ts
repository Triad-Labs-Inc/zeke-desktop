import { assert, describe, it } from "@effect/vitest";
import {
  type StudioChartSpec,
  type StudioDocumentOpResponse,
  StudioDocumentOpResponseSchema,
  studioDocumentToolNames,
  studioDocumentToolSchemas,
  zekeToolDefinitions,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { studioDocumentMcpServerName } from "../src/runner/adapters/documentOpsTools.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeMockAcpServer, makeReadyAntigravityDeps } from "./studioAntigravityTestHelpers.ts";
import { makeMockCodexRpcServer, makeReadyCodexDeps } from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeReadyClaudeDiscoveryDeps,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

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
  { operation: "export", fileId: "$lastFileId", format: "xlsx" },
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
  assert.strictEqual(responses.length, 7, `${harnessName}: expected 7 workflow step results`);
  const [created, readRes, patched, jsonExport, svgExport, pptxExport, xlsxExport] = responses;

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

  assert.isTrue(pptxExport?.ok && pptxExport.operation === "export");
  if (pptxExport?.ok && pptxExport.operation === "export") {
    assert.strictEqual(
      pptxExport.data.mimeType,
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    assert.strictEqual(pptxExport.data.encoding, "base64");
    assert.isTrue((pptxExport.data.contentBase64 ?? "").length > 0);
  }

  assert.isFalse(xlsxExport?.ok);
  if (xlsxExport !== undefined && !xlsxExport.ok) {
    assert.strictEqual(xlsxExport.error, "unsupported_format");
  }
};

const decodeDocOpResponse = Schema.decodeUnknownSync(StudioDocumentOpResponseSchema);
const decodeDocOpResponses = Schema.decodeUnknownSync(Schema.Array(StudioDocumentOpResponseSchema));
const decodeCodexToolResp = Schema.decodeUnknownSync(
  Schema.Struct({
    contentItems: Schema.Array(
      Schema.Struct({ type: Schema.Literal("inputText"), text: Schema.String }),
    ),
    success: Schema.Boolean,
  }),
);
const decodeMcpList = Schema.decodeUnknownSync(
  Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);
const decodeMcpCall = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
    isError: Schema.Boolean,
  }),
);

const getProp = (obj: unknown, key: string): unknown =>
  typeof obj === "object" && obj !== null ? Reflect.get(obj, key) : undefined;

const toolNameForOperation = (op: unknown): string => {
  if (op === "create") return studioDocumentToolNames.create;
  if (op === "read") return studioDocumentToolNames.read;
  if (op === "patch") return studioDocumentToolNames.patch;
  return studioDocumentToolNames.export;
};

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

      // Verify document is durably stored in the workspace's Studio library.
      const files = yield* studio.listLibraryFiles();
      assert.isTrue(files.ok);
      if (!files.ok) return;
      assert.strictEqual(files.data.length, 1);
      const versions = yield* studio.listLibraryFileVersions({
        fileId: files.data[0]!.fileId,
      });
      assert.isTrue(versions.ok);
      if (!versions.ok) return;
      // Only the latest copy stays uncompressed; the revision number counts both saves.
      assert.strictEqual(versions.data.length, 1);
      assert.strictEqual(versions.data[0]!.versionNumber, 2);
    }).pipe(Effect.provide(harness.layer));
  });

describe("Studio Shared Document Operations & Chart Data (#385)", () => {
  it.effect(
    "runs the exact same create -> read -> patch -> export workflow across claude-code, codex, antigravity, and fake harnesses through the real runner/supervisor/Main bridge",
    () =>
      Effect.gen(function* () {
        let claudeObservedToolNames: ReadonlyArray<string> = [];
        let codexExperimentalApiEnabled = false;
        let codexRegisteredToolNames: ReadonlyArray<string> = [];
        let codexPatchHasOneOfVariants = false;
        let acpRegisteredMcpUrl: string | null = null;
        let acpDiscoveredToolNames: ReadonlyArray<string> = [];
        let acpUnauthStatus = 0;

        const claudeAdapter = makeClaudeCodeAdapter({
          discoveryDeps: makeReadyClaudeDiscoveryDeps("claude-sonnet-4-6"),
          queryRunner: ({ options }) =>
            (async function* () {
              const mcpSrv = options?.mcpServers?.[studioDocumentMcpServerName];
              assert.isDefined(mcpSrv);
              const srvInstance: unknown =
                mcpSrv !== undefined && "instance" in mcpSrv ? mcpSrv.instance.server : undefined;
              const handlers: unknown =
                typeof srvInstance === "object" && srvInstance !== null
                  ? Reflect.get(srvInstance, "_requestHandlers")
                  : undefined;
              assert.instanceOf(handlers, Map);
              if (!(handlers instanceof Map)) return;
              const listFn: unknown = handlers.get("tools/list");
              const callFn: unknown = handlers.get("tools/call");
              assert.strictEqual(typeof listFn, "function");
              assert.strictEqual(typeof callFn, "function");
              if (typeof listFn !== "function" || typeof callFn !== "function") return;
              const listed = decodeMcpList(
                await Reflect.apply(listFn, srvInstance, [{ method: "tools/list", params: {} }]),
              );
              claudeObservedToolNames = listed.tools.map((t) => t.name);

              const results: Array<StudioDocumentOpResponse> = [];
              const state: { fileId?: string; versionId?: string; versionNumber?: number } = {};
              for (const rawStep of buildWorkflowSteps("claude-code")) {
                const step = substituteStepVars(rawStep, state);
                const { operation, ...toolArgs } = step;
                const mcpRes = decodeMcpCall(
                  await Reflect.apply(callFn, srvInstance, [
                    {
                      method: "tools/call",
                      params: { name: toolNameForOperation(operation), arguments: toolArgs },
                    },
                  ]),
                );
                const res = decodeDocOpResponse(JSON.parse(mcpRes.content[0]!.text));
                assert.strictEqual(mcpRes.isError, !res.ok);
                results.push(res);
                if (
                  res.ok &&
                  (res.operation === "create" ||
                    res.operation === "read" ||
                    res.operation === "patch")
                ) {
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
            })(),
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
                  const caps = getProp(msg.params, "capabilities");
                  codexExperimentalApiEnabled = getProp(caps, "experimentalApi") === true;
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                  const dyn = getProp(msg.params, "dynamicTools");
                  if (Array.isArray(dyn)) {
                    const parsedDyn = Schema.decodeUnknownSync(
                      Schema.Array(
                        Schema.Struct({
                          type: Schema.Literal("function"),
                          name: Schema.String,
                          inputSchema: Schema.Record(Schema.String, Schema.Unknown),
                        }),
                      ),
                    )(dyn);
                    codexRegisteredToolNames = parsedDyn.map((t) => t.name);
                    const patchSpec = parsedDyn.find(
                      (t) => t.name === studioDocumentToolNames.patch,
                    );
                    const ops = getProp(patchSpec?.inputSchema.properties, "ops");
                    const items = getProp(ops, "items");
                    const oneOf = getProp(items, "oneOf");
                    codexPatchHasOneOfVariants = Array.isArray(oneOf) && oneOf.length === 12;
                  }
                  send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: activeThreadId } } });
                } else if (msg.method === "turn/start") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurnId } } });
                  sendNextStep(send);
                }
                return;
              }
              if (typeof msg.id === "string" && msg.id.startsWith("codex-doc-")) {
                const wireResp = decodeCodexToolResp(msg.result);
                const res = decodeDocOpResponse(JSON.parse(wireResp.contentItems[0]!.text));
                assert.strictEqual(wireResp.success, res.ok);
                results.push(res);
                if (
                  res.ok &&
                  (res.operation === "create" ||
                    res.operation === "read" ||
                    res.operation === "patch")
                ) {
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
            const sessionId = "acp-sess-doc-1";
            let mcpEndpoint: { readonly url: string; readonly auth: string } | undefined;

            const runViaHttpMcp = async (
              promptId: unknown,
              send: (payload: Record<string, unknown>) => void,
            ) => {
              assert.isDefined(mcpEndpoint);
              if (mcpEndpoint === undefined) return;
              const unauth = await fetch(mcpEndpoint.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
              });
              acpUnauthStatus = unauth.status;

              const postMcp = async (
                method: string,
                params: Record<string, unknown>,
                id: number,
              ) => {
                const resp = await fetch(mcpEndpoint!.url, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: mcpEndpoint!.auth,
                  },
                  body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
                });
                assert.strictEqual(resp.status, 200);
                const body = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Unknown }))(
                  await resp.json(),
                );
                return body.result;
              };
              await postMcp("initialize", { protocolVersion: "2025-03-26" }, 1);
              const listed = decodeMcpList(await postMcp("tools/list", {}, 2));
              acpDiscoveredToolNames = listed.tools.map((t) => t.name);

              const results: Array<StudioDocumentOpResponse> = [];
              const state: { fileId?: string; versionId?: string; versionNumber?: number } = {};
              for (let i = 0; i < steps.length; i += 1) {
                const step = substituteStepVars(steps[i]!, state);
                const { operation, ...toolArgs } = step;
                const callOut = decodeMcpCall(
                  await postMcp(
                    "tools/call",
                    { name: toolNameForOperation(operation), arguments: toolArgs },
                    10 + i,
                  ),
                );
                const res = decodeDocOpResponse(JSON.parse(callOut.content[0]!.text));
                assert.strictEqual(callOut.isError, !res.ok);
                results.push(res);
                if (
                  res.ok &&
                  (res.operation === "create" ||
                    res.operation === "read" ||
                    res.operation === "patch")
                ) {
                  state.fileId = res.data.file.fileId;
                  state.versionId = res.data.version.versionId;
                  state.versionNumber = res.data.version.versionNumber;
                }
              }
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
              send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
            };

            const mock = makeMockAcpServer((msg, send) => {
              if (msg.method === "initialize") {
                send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { mcpCapabilities: { http: true } },
                  },
                });
              } else if (msg.method === "session/new") {
                const servers = getProp(msg.params, "mcpServers");
                if (Array.isArray(servers) && servers.length > 0) {
                  const first = Schema.decodeUnknownSync(
                    Schema.Struct({
                      type: Schema.Literal("http"),
                      name: Schema.String,
                      url: Schema.String,
                      headers: Schema.Array(
                        Schema.Struct({ name: Schema.String, value: Schema.String }),
                      ),
                    }),
                  )(servers[0]);
                  const auth = first.headers.find((h) => h.name === "Authorization")?.value ?? "";
                  mcpEndpoint = { url: first.url, auth };
                  acpRegisteredMcpUrl = first.url;
                }
                send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
              } else if (msg.method === "session/set_mode") {
                send({ jsonrpc: "2.0", id: msg.id, result: {} });
              } else if (msg.method === "session/prompt") {
                void runViaHttpMcp(msg.id, send);
              }
            });
            return { stdin: mock.stdin, stdout: mock.stdout, terminate: mock.terminate };
          },
        });

        const expectedTools = [...studioDocumentToolSchemas, ...zekeToolDefinitions].map(
          (tool) => tool.name,
        );

        // 1. claude-code (discovers + invokes tools through real SDK in-process MCP server)
        yield* runWorkflowWithAdapters(
          [claudeAdapter, codexAdapter, antigravityAdapter],
          "claude-code",
          "claude-sonnet-4-6",
          "claude-code",
        );
        assert.deepStrictEqual(claudeObservedToolNames, expectedTools);

        // 2. codex (registers dynamicTools on thread/start + handles DynamicToolCallResponse)
        yield* runWorkflowWithAdapters(
          [claudeAdapter, codexAdapter, antigravityAdapter],
          "codex",
          "gpt-6.3-astra",
          "codex",
        );
        assert.isTrue(codexExperimentalApiEnabled);
        assert.deepStrictEqual(codexRegisteredToolNames, expectedTools);
        assert.isTrue(codexPatchHasOneOfVariants);

        // 3. antigravity (registers authenticated loopback HTTP MCP server on session/new, discovers + calls tools, closes after run)
        yield* runWorkflowWithAdapters(
          [claudeAdapter, codexAdapter, antigravityAdapter],
          "antigravity",
          "gemini-3.1-pro",
          "antigravity",
        );
        assert.strictEqual(acpUnauthStatus, 401);
        assert.deepStrictEqual(acpDiscoveredToolNames, expectedTools);
        assert.isNotNull(acpRegisteredMcpUrl);
        const afterClose = yield* Effect.promise(() =>
          fetch(acpRegisteredMcpUrl!, { method: "POST" }).then(
            () => "still_open",
            () => "closed",
          ),
        );
        assert.strictEqual(afterClose, "closed");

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
    "registers and serves loopback HTTP MCP document tools on Codex thread/resume and closes cleanly",
    () =>
      Effect.gen(function* () {
        let resumeMcpUrl: string | null = null;
        let resumeDiscoveredTools: ReadonlyArray<string> = [];
        let resumeDocCreatedTitle = "";
        let turnCounter = 0;

        const resumeCodexAdapter = makeCodexAdapter({
          discoveryDeps: makeReadyCodexDeps(),
          spawnServer: async () => {
            const threadId = "thr-resume-doc-1";
            let resumeEndpoint: { readonly url: string; readonly auth: string } | undefined;

            const mock = makeMockCodexRpcServer((msg, send) => {
              if (msg.method === "initialize") {
                send({ jsonrpc: "2.0", id: msg.id, result: {} });
              } else if (msg.method === "thread/start") {
                send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
              } else if (msg.method === "thread/resume") {
                const cfg = getProp(msg.params, "config");
                const servers = getProp(cfg, "mcp_servers");
                const studioSrv = getProp(servers, studioDocumentMcpServerName);
                const parsedSrv = Schema.decodeUnknownSync(
                  Schema.Struct({
                    url: Schema.String,
                    http_headers: Schema.Struct({ Authorization: Schema.String }),
                  }),
                )(studioSrv);
                resumeEndpoint = { url: parsedSrv.url, auth: parsedSrv.http_headers.Authorization };
                resumeMcpUrl = parsedSrv.url;
                send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
              } else if (msg.method === "turn/start") {
                turnCounter += 1;
                const turnId = `turn-res-${turnCounter}`;
                send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
                if (turnCounter === 1) {
                  send({
                    jsonrpc: "2.0",
                    method: "item/completed",
                    params: {
                      threadId,
                      turnId,
                      item: { id: "m1", type: "agentMessage", text: "Turn 1 bound." },
                    },
                  });
                  send({
                    jsonrpc: "2.0",
                    method: "turn/completed",
                    params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
                  });
                } else {
                  void (async () => {
                    assert.isDefined(resumeEndpoint);
                    const post = async (
                      method: string,
                      params: Record<string, unknown>,
                      id: number,
                    ) => {
                      const resp = await fetch(resumeEndpoint!.url, {
                        method: "POST",
                        headers: {
                          "Content-Type": "application/json",
                          Authorization: resumeEndpoint!.auth,
                        },
                        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
                      });
                      assert.strictEqual(resp.status, 200);
                      return Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Unknown }))(
                        await resp.json(),
                      ).result;
                    };
                    await post("initialize", { protocolVersion: "2025-06-18" }, 1);
                    const listed = decodeMcpList(await post("tools/list", {}, 2));
                    resumeDiscoveredTools = listed.tools.map((t) => t.name);
                    const createdCall = decodeMcpCall(
                      await post(
                        "tools/call",
                        {
                          name: studioDocumentToolNames.create,
                          arguments: { kind: "slides", title: "Resumed Codex Deck" },
                          _meta: { "x-codex-turn-metadata": { turn_id: turnId } },
                        },
                        3,
                      ),
                    );
                    assert.isFalse(createdCall.isError);
                    const parsed = decodeDocOpResponse(JSON.parse(createdCall.content[0]!.text));
                    if (parsed.ok && parsed.operation === "create") {
                      resumeDocCreatedTitle = parsed.data.document.title;
                    }
                    send({
                      jsonrpc: "2.0",
                      method: "item/completed",
                      params: {
                        threadId,
                        turnId,
                        item: { id: "m2", type: "agentMessage", text: "Resumed turn ok." },
                      },
                    });
                    send({
                      jsonrpc: "2.0",
                      method: "turn/completed",
                      params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
                    });
                  })();
                }
              }
            });
            return { stdin: mock.stdin, stdout: mock.stdout, terminate: mock.terminate };
          },
        });

        const harness = makeStudioHarness({ adapters: () => [resumeCodexAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const chat = yield* studio.createChat({ title: "Codex Resume Docs" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;

          const run1 = yield* studio.startRun({
            chatId,
            clientRequestId: "codex-res-1",
            prompt: "Bind thread",
            target: makeBaseTarget(undefined, "codex", "gpt-6.3-astra"),
          });
          assert.isTrue(run1.ok);
          if (!run1.ok) return;
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (p) =>
                    p.ok &&
                    p.data.runs.some(
                      (r) => r.runId === run1.data.run.runId && r.status === "completed",
                    ),
                ),
              ),
          );

          const run2 = yield* studio.startRun({
            chatId,
            clientRequestId: "codex-res-2",
            prompt: "Create doc on resumed thread",
            target: makeBaseTarget(undefined, "codex", "gpt-6.3-astra"),
          });
          assert.isTrue(run2.ok);
          if (!run2.ok) return;
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (p) =>
                    p.ok &&
                    p.data.runs.some(
                      (r) => r.runId === run2.data.run.runId && r.status === "completed",
                    ),
                ),
              ),
          );
        }).pipe(Effect.provide(harness.layer));

        assert.deepStrictEqual(
          resumeDiscoveredTools,
          [...studioDocumentToolSchemas, ...zekeToolDefinitions].map((tool) => tool.name),
        );
        assert.strictEqual(resumeDocCreatedTitle, "Resumed Codex Deck");
        assert.isNotNull(resumeMcpUrl);
        const closed = yield* Effect.promise(() =>
          fetch(resumeMcpUrl!, { method: "POST" }).then(
            () => "still_open",
            () => "closed",
          ),
        );
        assert.strictEqual(closed, "closed");
      }),
  );
});
