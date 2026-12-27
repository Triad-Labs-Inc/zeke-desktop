import { assert, describe, it } from "@effect/vitest";
import {
  computeStudioChartLayout,
  type StudioChartSpec,
  StudioDocumentEnvelopeSchema,
  type StudioDocumentOpResponse,
  studioDocumentToolNames,
  studioDocumentToolSchemas,
  studioMaxDocumentCharts,
  studioMaxDocumentPatchOps,
} from "@zeke/shared";
import { Effect, Result, Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { promoteFileVersionToLibrary } from "../src/main/studio/studioLibraryPromotion.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  makeStudioDocumentSdkMcpServer,
  studioDocumentMcpServerName,
} from "../src/runner/adapters/documentOpsTools.ts";
import type { AdapterRunEmitter } from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { type StudioCreateDocumentIpcRequest, StudioIpcChannel } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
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

const decodeDocEnvelope = Schema.decodeUnknownSync(StudioDocumentEnvelopeSchema);

const extractDataValues = (markup: string): ReadonlyArray<string> =>
  Array.from(markup.matchAll(/data-value="([^"]+)"/g), (m) => m[1]!);

describe("Studio Document Validation, Asset Authorization & Claude SDK MCP (#385)", () => {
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
            assert.strictEqual(versions.length, 1);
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

          // 8. Smuggled host paths, URLs, traversal, camelCase/snake_case/nested arrays in props/metadata/body rejected.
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
              title: "Smuggled Nested Snake Library Array",
              initialBody: { library_file_ids: [[crossScopeFileId]] },
            },
            {
              kind: "slides",
              title: "Smuggled Uppercase Ref Key",
              initialBody: { IMAGE_URL: "undeclared-upper" },
            },
          ];
          for (const badReq of smuggledCases) {
            const res = yield* studio.createDocument(badReq);
            assert.isFalse(res.ok);
            if (!res.ok) {
              assert.strictEqual(res.error, "unauthorized_asset");
            }
          }

          // 9. Combined top-level + inline chart limit (> 64), duplicate inline chart ID, and order-independent chartId refs.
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

          const forwardRefDoc = yield* studio.createDocument({
            kind: "slides",
            title: "Forward Inline Chart Ref",
            initialDocument: {
              schemaVersion: 1,
              kind: "slides",
              docId: "forward-ref-doc",
              title: "Forward Inline Chart Ref",
              elements: [
                { id: "ref-el", kind: "chart", chartId: "inline-later" },
                { id: "src-el", kind: "chart", chart: { ...sampleChartSpec, id: "inline-later" } },
              ],
              assets: [],
              charts: [],
              metadata: {},
            },
          });
          assert.isTrue(forwardRefDoc.ok);
          if (forwardRefDoc.ok) {
            const reordered = yield* studio.patchDocument({
              fileId: forwardRefDoc.data.file.fileId,
              expectedBaseVersionId: forwardRefDoc.data.version.versionId,
              ops: [{ op: "reorder_elements", elementIds: ["src-el", "ref-el"] }],
            });
            assert.isTrue(reordered.ok);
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

  it("wires Claude Code SDK in-process MCP server (tools/list + tools/call) and provenance-gated permissions cleanly", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const bridge = {
      create: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      read: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      patch: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      export: async () => ({ ok: false as const, error: "not_found" as const, message: "unused" }),
      historyList: async () => ({
        ok: false as const,
        error: "not_found" as const,
        message: "unused",
      }),
      historyRestore: async () => ({
        ok: false as const,
        error: "not_found" as const,
        message: "unused",
      }),
      execute: async (req: Record<string, unknown>): Promise<StudioDocumentOpResponse> => {
        calls.push(req);
        if (req.operation === "read") {
          return { ok: false, error: "not_found", message: "missing" };
        }
        return { ok: false, error: "invalid_payload", message: "validated" };
      },
    };
    const mcpServer = makeStudioDocumentSdkMcpServer({ documentOps: bridge });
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

    const noopEmitter: AdapterRunEmitter = {
      emitStarted: () => {},
      emitPromptHandedOver: () => {},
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
      { mcpServer: { source: "sdk", name: studioDocumentMcpServerName }, isBypassing: false },
    );
    assert.strictEqual(perm.behavior, "allow");

    // What the person's own Claude Code settings ask about holds for Studio's tools too.
    for (const why of [
      { decisionReasonType: "rule" },
      { decisionReasonType: "hook" },
      { isAskRule: true },
    ]) {
      for (const isBypassing of [false, true]) {
        const asked = await evaluateClaudeToolPermission(
          permInput,
          `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.create}`,
          { kind: "slides", title: "Deck" },
          new AbortController().signal,
          { mcpServer: { source: "sdk", name: studioDocumentMcpServerName }, isBypassing, ...why },
        );
        assert.strictEqual(asked.behavior, "deny");
      }
    }

    // Spoofed non-SDK MCP server provenance must NOT auto-allow (routes to interactive approval -> denied).
    const spoofed = await evaluateClaudeToolPermission(
      permInput,
      `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.create}`,
      { kind: "slides", title: "Deck" },
      new AbortController().signal,
      { mcpServer: { source: "managed", name: studioDocumentMcpServerName }, isBypassing: false },
    );
    assert.strictEqual(spoofed.behavior, "deny");

    // Missing MCP server provenance (e.g. older Claude CLI) must fail closed and route through ordinary approval.
    const missingProvenance = await evaluateClaudeToolPermission(
      permInput,
      `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.patch}`,
      { fileId: "doc-1", expectedBaseVersionNumber: 1, ops: [] },
      new AbortController().signal,
      { isBypassing: false },
    );
    assert.strictEqual(missingProvenance.behavior, "deny");
  });

  it.effect(
    "reconciles unrecorded external edits before optimistic patch checks and latest export provenance",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;

          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Original Deck",
            relativePath: "original.slides.json",
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;

          // Simulate an external editor saving directly to `current/` before the
          // filesystem watcher's 750ms debounce fires.
          const currentAbs = path.join(dirs.scopeDir(scopeA), created.data.file.storagePath);
          const externalDoc = { ...created.data.document, title: "External Editor Title" };
          writeFileSync(currentAbs, `${JSON.stringify(externalDoc, null, 2)}\n`, "utf8");

          // Patching against stale v1 MUST fail with `version_conflict`, advance latest to v2,
          // and keep the external edit intact in live `current/`.
          const stalePatch = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Stale Agent Overwrite" }],
          });
          assert.isFalse(stalePatch.ok);
          if (stalePatch.ok) return;
          assert.strictEqual(stalePatch.error, "version_conflict");
          assert.strictEqual(stalePatch.latestVersion?.versionNumber, 2);

          const liveAfterConflict = Schema.decodeUnknownSync(StudioDocumentEnvelopeSchema)(
            JSON.parse(readFileSync(currentAbs, "utf8")),
          );
          assert.strictEqual(liveAfterConflict.title, "External Editor Title");

          // Latest read and latest export must both reflect v2 and carry matching v2 provenance.
          const latestRead = yield* studio.readDocument({ fileId });
          assert.isTrue(latestRead.ok);
          if (!latestRead.ok) return;
          assert.strictEqual(latestRead.data.version.versionNumber, 2);
          assert.strictEqual(latestRead.data.document.title, "External Editor Title");

          const latestExport = yield* studio.exportDocument({ fileId, format: "json" });
          assert.isTrue(latestExport.ok);
          if (!latestExport.ok) return;
          assert.strictEqual(latestExport.data.versionNumber, 2);
          assert.strictEqual(latestExport.data.versionId, latestRead.data.version.versionId);
          assert.include(latestExport.data.contentUtf8 ?? "", "External Editor Title");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves external saves that land during async staging or right before final publication and returns version_conflict",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const created = yield* studio.createDocument({
            kind: "slides",
            title: "Race Base",
            relativePath: "race.slides.json",
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          const currentAbs = path.join(dirs.scopeDir(scopeA), created.data.file.storagePath);
          const stageFile = (title: string) => {
            const payload = `${JSON.stringify({ ...created.data.document, title }, null, 2)}\n`;
            const tmpAbs = path.join(
              makeTempDir("studio-race-stage"),
              `${title.replaceAll(" ", "-")}.json`,
            );
            writeFileSync(tmpAbs, payload, "utf8");
            return {
              tmpAbs,
              payload,
              sha256: createHash("sha256").update(payload, "utf8").digest("hex"),
              sizeBytes: Buffer.byteLength(payload, "utf8"),
            };
          };

          // Interleaving 1: external save arrives during staging (before SQLite commit).
          const stale1 = stageFile("Stale Patch 1");
          const ext1Payload = `${JSON.stringify({ ...created.data.document, title: "External During Staging" }, null, 2)}\n`;
          const res1 = yield* Effect.result(
            promoteFileVersionToLibrary({
              store,
              directories: dirs,
              scope: scopeA,
              fileId,
              sourceAbsPath: stale1.tmpAbs,
              expectedSha256: stale1.sha256,
              expectedSizeBytes: stale1.sizeBytes,
              displayName: created.data.file.displayName,
              relativePath: created.data.file.relativePath,
              origin: "generated",
              mimeType: created.data.file.mimeType,
              sourceChatId: null,
              expectedLiveSha256: created.data.version.sha256,
              beforeCommit: () =>
                Effect.sync(() => {
                  writeFileSync(currentAbs, ext1Payload, "utf8");
                }),
            }),
          );
          assert.isTrue(
            Result.isFailure(res1) &&
              res1.failure["_tag"] === "StudioPromotionError" &&
              res1.failure.code === "version_conflict",
          );
          assert.include(readFileSync(currentAbs, "utf8"), "External During Staging");
          const ext1Sha = createHash("sha256").update(ext1Payload, "utf8").digest("hex");
          const fileBeforeRead1 = yield* store.getLibraryFile(scopeA, fileId);
          const versionsBeforeRead1 = yield* store.listLibraryFileVersions(scopeA, fileId);
          const latestBeforeRead1 = versionsBeforeRead1.find(
            (v) => v.versionId === fileBeforeRead1?.latestVersionId,
          );
          assert.isDefined(latestBeforeRead1);
          assert.strictEqual(latestBeforeRead1.sha256, ext1Sha);

          const after1 = yield* studio.readDocument({ fileId });
          assert.isTrue(after1.ok);
          if (!after1.ok) return;
          assert.strictEqual(after1.data.document.title, "External During Staging");

          // Interleaving 2: external save arrives right before final publication (after SQLite commit).
          const stale2 = stageFile("Stale Patch 2");
          const ext2Payload = `${JSON.stringify({ ...created.data.document, title: "External Before Publish" }, null, 2)}\n`;
          const res2 = yield* Effect.result(
            promoteFileVersionToLibrary({
              store,
              directories: dirs,
              scope: scopeA,
              fileId,
              sourceAbsPath: stale2.tmpAbs,
              expectedSha256: stale2.sha256,
              expectedSizeBytes: stale2.sizeBytes,
              displayName: created.data.file.displayName,
              relativePath: created.data.file.relativePath,
              origin: "generated",
              mimeType: created.data.file.mimeType,
              sourceChatId: null,
              expectedLiveSha256: after1.data.version.sha256,
              beforePublishCurrent: () =>
                Effect.sync(() => {
                  writeFileSync(currentAbs, ext2Payload, "utf8");
                }),
            }),
          );
          assert.isTrue(
            Result.isFailure(res2) &&
              res2.failure["_tag"] === "StudioPromotionError" &&
              res2.failure.code === "version_conflict",
          );
          assert.include(readFileSync(currentAbs, "utf8"), "External Before Publish");
          const ext2Sha = createHash("sha256").update(ext2Payload, "utf8").digest("hex");
          const fileBeforeRead2 = yield* store.getLibraryFile(scopeA, fileId);
          const versionsBeforeRead2 = yield* store.listLibraryFileVersions(scopeA, fileId);
          const latestBeforeRead2 = versionsBeforeRead2.find(
            (v) => v.versionId === fileBeforeRead2?.latestVersionId,
          );
          assert.isDefined(latestBeforeRead2);
          assert.strictEqual(latestBeforeRead2.sha256, ext2Sha);

          const after2 = yield* studio.readDocument({ fileId });
          assert.isTrue(after2.ok);
          if (!after2.ok) return;
          assert.strictEqual(after2.data.document.title, "External Before Publish");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "resolves unique scoped relativePath/displayName across read/patch/export and rejects ambiguous, deleted, cross-scope, traversal, and prototype-polluting refs",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const chatA = yield* studio.createChat({ title: "Chat A" });
          const chatB = yield* studio.createChat({ title: "Chat B" });
          assert.isTrue(chatA.ok && chatB.ok);
          if (!chatA.ok || !chatB.ok) return;

          // 1. Unique scoped `relativePath` and `displayName` resolve cleanly for read, patch, and export.
          const uniqueDoc = yield* studio.createDocument({
            kind: "slides",
            title: "Q1 Review",
            relativePath: "decks/Q1-Review.slides.json",
            chatId: chatA.data.chatId,
          });
          assert.isTrue(uniqueDoc.ok);
          if (!uniqueDoc.ok) return;
          const uniqueId = uniqueDoc.data.file.fileId;

          const readByRelPath = yield* studio.readDocument({
            fileId: "decks/Q1-Review.slides.json",
          });
          assert.isTrue(readByRelPath.ok);
          if (!readByRelPath.ok) return;
          assert.strictEqual(readByRelPath.data.file.fileId, uniqueId);

          const patchByDisplayName = yield* studio.patchDocument({
            fileId: "Q1-Review.slides.json",
            expectedBaseVersionNumber: 1,
            ops: [{ op: "set_title", title: "Q1 Review Updated" }],
          });
          assert.isTrue(patchByDisplayName.ok);
          if (!patchByDisplayName.ok) return;
          assert.strictEqual(patchByDisplayName.data.file.fileId, uniqueId);
          assert.strictEqual(patchByDisplayName.data.version.versionNumber, 2);

          const exportByDisplayName = yield* studio.exportDocument({
            fileId: "Q1-Review.slides.json",
            format: "json",
          });
          assert.isTrue(exportByDisplayName.ok);
          if (!exportByDisplayName.ok) return;
          assert.strictEqual(exportByDisplayName.data.fileId, uniqueId);
          assert.include(exportByDisplayName.data.contentUtf8 ?? "", "Q1 Review Updated");

          // 2. Ambiguous `displayName` (>1 active doc in scope) fails closed listing candidate fileIds;
          //    exact `relativePath` still resolves uniquely without guessing.
          const dupA = yield* studio.createDocument({
            kind: "slides",
            title: "Shared",
            relativePath: "alpha/Shared.slides.json",
            chatId: chatA.data.chatId,
          });
          const dupB = yield* studio.createDocument({
            kind: "slides",
            title: "Shared",
            relativePath: "beta/Shared.slides.json",
            chatId: chatB.data.chatId,
          });
          assert.isTrue(dupA.ok && dupB.ok);
          if (!dupA.ok || !dupB.ok) return;

          const ambiguous = yield* studio.readDocument({ fileId: "Shared.slides.json" });
          assert.isFalse(ambiguous.ok);
          if (!ambiguous.ok) {
            assert.strictEqual(ambiguous.error, "invalid_payload");
            assert.include(ambiguous.message, dupA.data.file.fileId);
            assert.include(ambiguous.message, dupB.data.file.fileId);
          }
          const exactAlpha = yield* studio.readDocument({ fileId: "alpha/Shared.slides.json" });
          assert.isTrue(exactAlpha.ok);
          if (exactAlpha.ok) {
            assert.strictEqual(exactAlpha.data.file.fileId, dupA.data.file.fileId);
          }

          // 3. Soft-deleted document is NEVER matched by relativePath or displayName.
          yield* store.deleteLibraryFile(scopeA, uniqueId);
          const readDeleted = yield* studio.readDocument({ fileId: "Q1-Review.slides.json" });
          assert.isFalse(readDeleted.ok);
          if (!readDeleted.ok) {
            assert.strictEqual(readDeleted.error, "not_found");
          }

          // 4. Cross-scope document is NEVER matched from scopeA.
          yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const docB = yield* studio.createDocument({
            kind: "sheets",
            title: "Secret Budget",
            relativePath: "Secret-Budget.sheets.json",
          });
          assert.isTrue(docB.ok);
          yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
          const crossScope = yield* studio.readDocument({ fileId: "Secret-Budget.sheets.json" });
          assert.isFalse(crossScope.ok);
          if (!crossScope.ok) {
            assert.strictEqual(crossScope.error, "not_found");
          }

          // 5. Traversal, host paths, URI schemes, backslashes, and prototype-polluting keys fail closed.
          for (const badRef of [
            "../secret.slides.json",
            "decks/../secret.slides.json",
            "/etc/passwd",
            "file:///etc/passwd",
            "~/secret.slides.json",
            "decks\\Q1.slides.json",
            "__proto__",
            "constructor",
            "prototype",
          ]) {
            const bad = yield* studio.readDocument({ fileId: badRef });
            assert.isFalse(bad.ok, `expected "${badRef}" to fail closed`);
            if (!bad.ok) {
              assert.strictEqual(bad.error, "invalid_payload");
            }
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
