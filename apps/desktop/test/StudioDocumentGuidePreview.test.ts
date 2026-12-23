import { assert, describe, it } from "@effect/vitest";
import {
  getStudioDocumentGuide,
  type StudioDocumentOpResponse,
  StudioDocumentOpResponseSchema,
  studioDocumentToolNames,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
  studioSheetsSchemaVersion,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  studioDocumentWorkflowInstructions,
  wrapPromptWithStudioInstructions,
} from "../src/main/studio/studioDispatch.ts";
import { formatValidationFailure } from "../src/main/studio/studioDocumentValidation.ts";
import type { StudioSlidesPreviewRenderer } from "../src/main/studio/studioSlidesPreview.ts";
import { isVerifiedStudioDocumentMcpCall } from "../src/runner/adapters/antigravityPermissions.ts";
import {
  formatCodexDynamicToolCallResponse,
  formatMcpDocumentToolCallResult,
  isStudioDocumentMcpToolName,
  isStudioDocumentToolName,
  studioDocumentMcpServerName,
} from "../src/runner/adapters/documentOpsTools.ts";
import { startStudioDocumentMcpHttpServer } from "../src/runner/adapters/studioDocumentMcpHttp.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterDocumentOpsBridge, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const stubUnsupportedDocOp = async () => ({
  ok: false as const,
  error: "not_found" as const,
  message: "stub",
});

const makeStubDocumentOpsBridge = (
  execute: (request: Record<string, unknown>) => Promise<StudioDocumentOpResponse>,
): AdapterDocumentOpsBridge => ({
  create: stubUnsupportedDocOp,
  read: stubUnsupportedDocOp,
  patch: stubUnsupportedDocOp,
  export: stubUnsupportedDocOp,
  historyList: stubUnsupportedDocOp,
  historyRestore: stubUnsupportedDocOp,
  execute,
});

// Minimal 1x1 PNG header bytes for preview renderer mocks.
const fakePngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const makeDocOpRunnerAdapter = (
  runScript: (
    execute: (request: Record<string, unknown>) => Promise<StudioDocumentOpResponse>,
    prompt: string,
  ) => Promise<void>,
): HarnessAdapter => ({
  ...makeFakeAdapter({ provider: "claude-code" }),
  startRun: async (input) => {
    input.emitter.emitStarted();
    input.emitter.emitProviderSessionBound({
      providerSessionId: "sess-doc-guide-1",
      nativeSessionRef: "native-doc-guide-1",
      configDir: null,
      credentialGeneration: 0,
    });
    await runScript(
      (req) =>
        input.documentOps?.execute(req) ??
        Promise.resolve({ ok: false, error: "not_found", message: "No documentOps bridge" }),
      input.prompt,
    );
    input.emitter.emitTextDelta("Done.");
    input.emitter.emitTerminal({ status: "completed" });
    return { cancel: async () => {}, done: Promise.resolve() };
  },
});

describe("Studio document guide, multi-issue validation, diagnostics, preview & instructions", () => {
  it.effect(
    "returns slides/sheets guides, reports all validation issues at once, attaches overflow diagnostics, and previews slides with PNGs",
    () =>
      Effect.gen(function* () {
        const renderedRequests: Array<ReadonlyArray<number>> = [];
        const renderedHtmlBySlide = new Map<number, string>();
        const mockPreviewRenderer: StudioSlidesPreviewRenderer = async (request) => {
          renderedRequests.push(request.slides.map((s) => s.slideNumber));
          for (const slide of request.slides) {
            renderedHtmlBySlide.set(slide.slideNumber, slide.html);
          }
          return {
            visualAvailable: true,
            slides: request.slides.map((s) => ({
              slideNumber: s.slideNumber,
              pngBytes: fakePngBytes,
            })),
          };
        };

        const responses: Record<string, StudioDocumentOpResponse> = {};
        const receivedPrompts: Array<string> = [];

        const harness = makeStudioHarness({
          slidesPreviewRenderer: mockPreviewRenderer,
          adapters: () => [
            makeDocOpRunnerAdapter(async (exec, prompt) => {
              receivedPrompts.push(prompt);
              if (receivedPrompts.length === 1) {
                responses.slidesGuide = await exec({ operation: "guide", kind: "slides" });
                responses.docGuideRefused = await exec({ operation: "guide", kind: "doc" });

                // Multi-issue invalid slides deck (3+ simultaneous schema errors).
                responses.invalidDeck = await exec({
                  operation: "create",
                  kind: "slides",
                  title: "Broken Deck",
                  initialBody: {
                    deck: {
                      schemaVersion: studioSlidesSchemaVersion,
                      width: studioSlideWidth,
                      height: studioSlideHeight,
                      theme: {
                        background: "not-a-hex",
                        accent: "rgb(1,2,3)",
                      },
                      slides: [
                        {
                          id: "slide-1",
                          elements: [
                            {
                              id: "bad-text",
                              kind: "text",
                              x: 80,
                              y: 80,
                              width: 400,
                              height: 100,
                              color: "red",
                              paragraphs: [{ runs: [{ text: "Line 1\nLine 2" }] }],
                            },
                          ],
                        },
                      ],
                    },
                  },
                });

                // Valid deck with intentional text overflow on slide 1 + clean slide 2.
                responses.createdDeck = await exec({
                  operation: "create",
                  kind: "slides",
                  title: "Board Update",
                  initialBody: {
                    deck: {
                      schemaVersion: studioSlidesSchemaVersion,
                      width: studioSlideWidth,
                      height: studioSlideHeight,
                      slides: [
                        {
                          id: "slide-1",
                          title: "Executive Summary",
                          elements: [
                            {
                              id: "overflow-box",
                              kind: "text",
                              x: 80,
                              y: 80,
                              width: 220,
                              height: 36,
                              fontSize: 28,
                              paragraphs: [
                                {
                                  runs: [
                                    {
                                      text: "This long headline intentionally overflows its narrow and shallow bounding box across multiple lines.",
                                    },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                        {
                          id: "slide-2",
                          title: "Clean Slide",
                          elements: [
                            {
                              id: "clean-title",
                              kind: "text",
                              x: 80,
                              y: 80,
                              width: 900,
                              height: 80,
                              fontSize: 32,
                              paragraphs: [{ runs: [{ text: "All metrics on track" }] }],
                            },
                            {
                              id: "s2-chart",
                              kind: "chart",
                              x: 80,
                              y: 200,
                              width: 560,
                              height: 360,
                              chart: {
                                id: "preview-arr-chart",
                                kind: "column",
                                title: "ARR",
                                categories: ["Q1", "Q2"],
                                series: [{ id: "arr", name: "ARR", values: [4, 6] }],
                              },
                            },
                          ],
                        },
                      ],
                    },
                  },
                });

                if (responses.createdDeck.ok && responses.createdDeck.operation === "create") {
                  const fileId = responses.createdDeck.data.file.fileId;
                  responses.previewAll = await exec({
                    operation: "preview",
                    fileId,
                  });
                  responses.previewOutOfRange = await exec({
                    operation: "preview",
                    fileId,
                    slideNumbers: [9],
                  });

                  // Patch to fix overflow.
                  responses.patchedDeck = await exec({
                    operation: "patch",
                    fileId,
                    expectedBaseVersionNumber: 1,
                    ops: [
                      {
                        op: "replace_body",
                        body: {
                          deck: {
                            schemaVersion: studioSlidesSchemaVersion,
                            width: studioSlideWidth,
                            height: studioSlideHeight,
                            slides: [
                              {
                                id: "slide-1",
                                title: "Executive Summary",
                                elements: [
                                  {
                                    id: "overflow-box",
                                    kind: "text",
                                    x: 80,
                                    y: 80,
                                    width: 1120,
                                    height: 200,
                                    fontSize: 28,
                                    paragraphs: [
                                      {
                                        runs: [
                                          {
                                            text: "Concise headline that fits cleanly inside box.",
                                          },
                                        ],
                                      },
                                    ],
                                  },
                                ],
                              },
                            ],
                          },
                        },
                      },
                    ],
                  });
                }
              }
            }),
          ],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const createdChat = yield* studio.createChat();
          assert.isTrue(createdChat.ok);
          if (!createdChat.ok) return;
          const chatId = createdChat.data.chatId;
          yield* studio.setVisibleChat(chatId);

          const run1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-guide-slides-1",
            prompt: "Build a board update deck",
            target: makeBaseTarget({ provider: "claude-code" }),
          });
          assert.isTrue(run1.ok);
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (page) =>
                    page.ok && page.data.runs.filter((r) => r.status === "completed").length === 1,
                ),
              ),
          );

          // Turn 2 on same session should NOT re-inject <studio_instructions>.
          const run2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-guide-slides-2",
            prompt: "Polish slide 2",
            target: makeBaseTarget({ provider: "claude-code" }),
          });
          assert.isTrue(run2.ok);
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (page) =>
                    page.ok && page.data.runs.filter((r) => r.status === "completed").length === 2,
                ),
              ),
          );

          const page = yield* studio.getChatPage(chatId);
          assert.isTrue(page.ok);
          if (!page.ok) return;
          // Saved user messages stay clean.
          assert.strictEqual(page.data.messages[0]?.content, "Build a board update deck");
          assert.notInclude(page.data.messages[0]?.content ?? "", "<studio_instructions>");
        }).pipe(Effect.provide(harness.layer));

        // Verify <studio_instructions> injected on turn 1 only (not repeated on resumed turn 2).
        assert.strictEqual(receivedPrompts.length, 2);
        assert.include(receivedPrompts[0]!, "<studio_instructions>");
        assert.include(receivedPrompts[0]!, studioDocumentToolNames.guide);
        assert.notInclude(receivedPrompts[1]!, "<studio_instructions>");

        // Guide responses.
        assert.isTrue(responses.slidesGuide?.ok === true);
        if (responses.slidesGuide?.ok && responses.slidesGuide.operation === "guide") {
          assert.strictEqual(responses.slidesGuide.data.kind, "slides");
          assert.strictEqual(responses.slidesGuide.data.schemaVersion, studioSlidesSchemaVersion);
        }
        assert.isTrue(responses.docGuideRefused?.ok === false);
        if (responses.docGuideRefused?.ok === false) {
          assert.include(responses.docGuideRefused.message, ".doc.json");
          assert.include(responses.docGuideRefused.message, "whiteboards (.board.json)");
        }

        // Multi-issue validation response.
        assert.isTrue(responses.invalidDeck?.ok === false);
        if (responses.invalidDeck && !responses.invalidDeck.ok) {
          assert.strictEqual(responses.invalidDeck.error, "invalid_payload");
          assert.isDefined(responses.invalidDeck.validationIssues);
          assert.isAtLeast(responses.invalidDeck.validationIssues.length, 3);
          assert.include(responses.invalidDeck.message, "studio_document_guide");
          assert.isTrue(
            Option.isSome(
              Schema.decodeUnknownOption(StudioDocumentOpResponseSchema)(responses.invalidDeck),
            ),
          );
        }

        // Create diagnostics detect overflow.
        assert.isTrue(responses.createdDeck?.ok === true);
        if (responses.createdDeck?.ok && responses.createdDeck.operation === "create") {
          assert.isDefined(responses.createdDeck.data.diagnostics);
          assert.strictEqual(responses.createdDeck.data.diagnostics?.kind, "slides");
          if (responses.createdDeck.data.diagnostics?.kind === "slides") {
            assert.strictEqual(responses.createdDeck.data.diagnostics.slideCount, 2);
            assert.isAtLeast(responses.createdDeck.data.diagnostics.overflowIssueCount, 1);
            assert.strictEqual(
              responses.createdDeck.data.diagnostics.overflowIssues[0]?.kind,
              "text_overflow",
            );
          }
        }

        // Preview rendered both slides + PNG bytes + overflow diagnostics.
        assert.deepStrictEqual(renderedRequests, [[1, 2]]);
        // Slide preview CSS scopes full-size stretch to `body > svg` so nested chart SVGs keep their box dimensions.
        const slide2Html = renderedHtmlBySlide.get(2) ?? "";
        assert.include(slide2Html, "body > svg { display: block; width: 100%; height: 100%; }");
        assert.notInclude(slide2Html, "\nsvg {");
        assert.include(slide2Html, 'width="560"');
        assert.include(slide2Html, 'height="360"');
        assert.isTrue(responses.previewAll?.ok === true);
        if (
          responses.previewAll?.ok &&
          responses.previewAll.operation === "preview" &&
          responses.previewAll.data.kind === "slides"
        ) {
          assert.isTrue(responses.previewAll.data.visualAvailable);
          assert.strictEqual(responses.previewAll.data.slideCount, 2);
          assert.strictEqual(responses.previewAll.data.slides.length, 2);
          assert.isDefined(responses.previewAll.data.slides[0]?.pngBase64);
          assert.include(
            responses.previewAll.data.slides[1]?.textPreview ?? "",
            "All metrics on track",
          );
          assert.isAtLeast(responses.previewAll.data.overflowIssueCount, 1);
        }

        // Out-of-range slide number rejected cleanly.
        assert.isTrue(responses.previewOutOfRange?.ok === false);
        if (responses.previewOutOfRange && !responses.previewOutOfRange.ok) {
          assert.strictEqual(responses.previewOutOfRange.error, "invalid_payload");
        }

        // Patch diagnostics clear overflow to 0.
        assert.isTrue(responses.patchedDeck?.ok === true);
        if (responses.patchedDeck?.ok && responses.patchedDeck.operation === "patch") {
          assert.strictEqual(responses.patchedDeck.data.diagnostics?.kind, "slides");
          if (responses.patchedDeck.data.diagnostics?.kind === "slides") {
            assert.strictEqual(responses.patchedDeck.data.diagnostics.overflowIssueCount, 0);
            assert.deepStrictEqual(responses.patchedDeck.data.diagnostics.overflowIssues, []);
          }
        }
      }),
  );

  it.effect(
    "returns sheets guide, multi-issue validation errors, formula error diagnostics, and evaluated grid preview",
    () =>
      Effect.gen(function* () {
        const responses: Record<string, StudioDocumentOpResponse> = {};

        const harness = makeStudioHarness({
          adapters: () => [
            makeDocOpRunnerAdapter(async (exec) => {
              responses.sheetsGuide = await exec({ operation: "guide", kind: "sheets" });

              // Multi-issue invalid workbook.
              responses.invalidWorkbook = await exec({
                operation: "create",
                kind: "sheets",
                title: "Broken Model",
                initialBody: {
                  workbook: {
                    schemaVersion: studioSheetsSchemaVersion,
                    sheets: [
                      {
                        sheetId: "sheet-1",
                        name: "Bad/Name",
                        index: 0,
                        cells: {
                          A1: { input: "100", style: { bgColor: "blue" } },
                          NOT_A_CELL: { input: "200" },
                        },
                      },
                    ],
                    charts: [],
                  },
                },
              });

              // Valid workbook with a #DIV/0! formula error.
              responses.createdSheet = await exec({
                operation: "create",
                kind: "sheets",
                title: "Revenue Model",
                initialBody: {
                  workbook: {
                    schemaVersion: studioSheetsSchemaVersion,
                    sheets: [
                      {
                        sheetId: "summary",
                        name: "Summary",
                        index: 0,
                        cells: {
                          A1: { input: "Metric" },
                          B1: { input: "Value" },
                          A2: { input: "Revenue" },
                          B2: { input: "1000", numberFormat: "$#,##0" },
                          A3: { input: "Divisor" },
                          B3: { input: "0" },
                          A4: { input: "Ratio" },
                          B4: { input: "=B2/B3" },
                        },
                      },
                      {
                        sheetId: "offset-data",
                        name: "Q3 Summary (USD)",
                        index: 1,
                        cells: {
                          N35: { input: "Region" },
                          O35: { input: "ARR" },
                          N36: { input: "EMEA" },
                          O36: { input: "42000", numberFormat: "$#,##0" },
                        },
                      },
                      {
                        sheetId: "sheet-by-name-collision",
                        name: "target-id",
                        index: 2,
                        cells: { A1: { input: "WrongSheetNamedTargetId" } },
                      },
                      {
                        sheetId: "target-id",
                        name: "Exact ID Winner",
                        index: 3,
                        cells: { A1: { input: "RightSheetMatchedById" } },
                      },
                    ],
                    charts: [],
                  },
                },
              });

              if (responses.createdSheet.ok && responses.createdSheet.operation === "create") {
                const fileId = responses.createdSheet.data.file.fileId;
                responses.previewWithError = await exec({
                  operation: "preview",
                  fileId,
                });
                responses.previewMissingSheet = await exec({
                  operation: "preview",
                  fileId,
                  sheetId: "nonexistent",
                });

                // Fix B3 via incremental sheetOps.
                responses.patchedSheet = await exec({
                  operation: "patch",
                  fileId,
                  expectedBaseVersionNumber: 1,
                  ops: [
                    {
                      op: "replace_body",
                      body: {
                        sheetOps: [
                          {
                            op: "set_cells",
                            sheetId: "summary",
                            cells: { B3: { input: "4" } },
                          },
                        ],
                      },
                    },
                  ],
                });

                responses.previewFixed = await exec({
                  operation: "preview",
                  fileId,
                  sheetId: "Summary",
                });
                responses.previewNamedSparseSheet = await exec({
                  operation: "preview",
                  fileId,
                  sheetId: "Q3 Summary (USD)",
                });
                responses.previewExactIdOverName = await exec({
                  operation: "preview",
                  fileId,
                  sheetId: "target-id",
                });
              }
            }),
          ],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const createdChat = yield* studio.createChat();
          assert.isTrue(createdChat.ok);
          if (!createdChat.ok) return;
          const chatId = createdChat.data.chatId;
          yield* studio.setVisibleChat(chatId);

          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-guide-sheets-1",
            prompt: "Build revenue model",
            target: makeBaseTarget({ provider: "claude-code" }),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map(
                  (page) =>
                    page.ok && page.data.runs.filter((r) => r.status === "completed").length === 1,
                ),
              ),
          );
        }).pipe(Effect.provide(harness.layer));

        assert.isTrue(responses.sheetsGuide?.ok === true);
        if (responses.sheetsGuide?.ok && responses.sheetsGuide.operation === "guide") {
          assert.strictEqual(responses.sheetsGuide.data.kind, "sheets");
        }

        // Multi-issue validation errors reported together.
        assert.isTrue(responses.invalidWorkbook?.ok === false);
        if (responses.invalidWorkbook && !responses.invalidWorkbook.ok) {
          assert.strictEqual(responses.invalidWorkbook.error, "invalid_payload");
          assert.isAtLeast(responses.invalidWorkbook.validationIssues?.length ?? 0, 3);
          assert.include(responses.invalidWorkbook.message, "studio_document_guide");
        }

        // Create diagnostics surface formula error cell B4.
        assert.isTrue(responses.createdSheet?.ok === true);
        if (responses.createdSheet?.ok && responses.createdSheet.operation === "create") {
          assert.strictEqual(responses.createdSheet.data.diagnostics?.kind, "sheets");
          if (responses.createdSheet.data.diagnostics?.kind === "sheets") {
            assert.strictEqual(responses.createdSheet.data.diagnostics.formulaErrorCount, 1);
            assert.strictEqual(
              responses.createdSheet.data.diagnostics.formulaErrors[0]?.cell,
              "B4",
            );
            assert.include(
              responses.createdSheet.data.diagnostics.formulaErrors[0]?.error ?? "",
              "#DIV/0!",
            );
          }
        }

        // Preview includes evaluated Markdown table + formula errors.
        assert.isTrue(responses.previewWithError?.ok === true);
        if (
          responses.previewWithError?.ok &&
          responses.previewWithError.operation === "preview" &&
          responses.previewWithError.data.kind === "sheets"
        ) {
          assert.strictEqual(responses.previewWithError.data.formulaErrorCount, 1);
          assert.include(responses.previewWithError.data.selectedSheet.markdownTable, "Revenue");
          assert.include(responses.previewWithError.data.selectedSheet.markdownTable, "#DIV/0!");
          assert.strictEqual(
            responses.previewWithError.data.selectedSheet.formulasSample[0]?.cell,
            "B4",
          );
        }

        assert.isTrue(responses.previewMissingSheet?.ok === false);
        if (responses.previewMissingSheet && !responses.previewMissingSheet.ok) {
          assert.strictEqual(responses.previewMissingSheet.error, "not_found");
        }

        // After patch, formula error clears and evaluated preview shows 250.
        assert.isTrue(responses.patchedSheet?.ok === true);
        if (responses.patchedSheet?.ok && responses.patchedSheet.operation === "patch") {
          assert.strictEqual(responses.patchedSheet.data.diagnostics?.kind, "sheets");
          if (responses.patchedSheet.data.diagnostics?.kind === "sheets") {
            assert.strictEqual(responses.patchedSheet.data.diagnostics.formulaErrorCount, 0);
          }
        }
        assert.isTrue(responses.previewFixed?.ok === true);
        if (
          responses.previewFixed?.ok &&
          responses.previewFixed.operation === "preview" &&
          responses.previewFixed.data.kind === "sheets"
        ) {
          assert.strictEqual(responses.previewFixed.data.formulaErrorCount, 0);
          assert.include(responses.previewFixed.data.selectedSheet.markdownTable, "250");
        }

        // Preview accepts Excel sheet names with spaces/punctuation AND renders sparse/offset cells.
        assert.isTrue(responses.previewNamedSparseSheet?.ok === true);
        if (
          responses.previewNamedSparseSheet?.ok &&
          responses.previewNamedSparseSheet.operation === "preview" &&
          responses.previewNamedSparseSheet.data.kind === "sheets"
        ) {
          assert.strictEqual(
            responses.previewNamedSparseSheet.data.selectedSheet.name,
            "Q3 Summary (USD)",
          );
          assert.include(
            responses.previewNamedSparseSheet.data.selectedSheet.markdownTable,
            "EMEA",
          );
          assert.include(
            responses.previewNamedSparseSheet.data.selectedSheet.markdownTable,
            "$42,000",
          );
          assert.include(
            responses.previewNamedSparseSheet.data.selectedSheet.markdownTable,
            "| N |",
          );
        }

        // Exact sheetId must take precedence over an earlier sheet whose tab name matches.
        assert.isTrue(responses.previewExactIdOverName?.ok === true);
        if (
          responses.previewExactIdOverName?.ok &&
          responses.previewExactIdOverName.operation === "preview" &&
          responses.previewExactIdOverName.data.kind === "sheets"
        ) {
          assert.strictEqual(
            responses.previewExactIdOverName.data.selectedSheet.sheetId,
            "target-id",
          );
          assert.strictEqual(
            responses.previewExactIdOverName.data.selectedSheet.name,
            "Exact ID Winner",
          );
          assert.include(
            responses.previewExactIdOverName.data.selectedSheet.markdownTable,
            "RightSheetMatchedById",
          );
        }
      }),
  );

  it("formats slides preview PNGs as multimodal content blocks across MCP and Codex without bloating JSON text", async () => {
    const pngBase64 = Buffer.from(fakePngBytes).toString("base64");
    const previewResponse: StudioDocumentOpResponse = {
      ok: true,
      operation: "preview",
      data: {
        kind: "slides",
        fileId: "file-1",
        versionId: "ver-1",
        versionNumber: 1,
        title: "Deck",
        slideCount: 1,
        width: 960,
        height: 540,
        visualAvailable: true,
        overflowIssueCount: 0,
        overflowIssues: [],
        slides: [
          {
            slideNumber: 1,
            slideId: "slide-1",
            title: "Cover",
            elementCount: 2,
            textPreview: "Cover",
            overflowCount: 0,
            pngBase64,
          },
        ],
      },
    };

    const mcpFormatted = formatMcpDocumentToolCallResult(previewResponse);
    assert.isFalse(mcpFormatted.isError);
    assert.strictEqual(mcpFormatted.content.length, 2);
    assert.strictEqual(mcpFormatted.content[0]?.type, "text");
    if (mcpFormatted.content[0]?.type === "text") {
      assert.notInclude(mcpFormatted.content[0].text, pngBase64);
      assert.include(mcpFormatted.content[0].text, '"imageAttached":true');
    }
    assert.deepStrictEqual(mcpFormatted.content[1], {
      type: "image",
      data: pngBase64,
      mimeType: "image/png",
    });

    const codexFormatted = formatCodexDynamicToolCallResponse(previewResponse);
    assert.isTrue(codexFormatted.success);
    assert.strictEqual(codexFormatted.contentItems.length, 2);
    assert.strictEqual(codexFormatted.contentItems[0]?.type, "inputText");
    if (codexFormatted.contentItems[0]?.type === "inputText") {
      assert.notInclude(codexFormatted.contentItems[0].text, pngBase64);
    }
    assert.deepStrictEqual(codexFormatted.contentItems[1], {
      type: "inputImage",
      imageUrl: `data:image/png;base64,${pngBase64}`,
    });

    // Verify HTTP MCP server exposes guide & preview and streams image blocks.
    const server = await startStudioDocumentMcpHttpServer(
      makeStubDocumentOpsBridge(async (req) => {
        if (req.operation === "guide") {
          return {
            ok: true,
            operation: "guide",
            data: getStudioDocumentGuide("slides"),
          };
        }
        return previewResponse;
      }),
    );
    try {
      const headers = {
        accept: "application/json",
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
        "mcp-protocol-version": "2025-03-26",
      };
      const listRes = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const listJson: unknown = await listRes.json();
      const toolsListSchema = Schema.Struct({
        result: Schema.Struct({
          tools: Schema.Array(Schema.Struct({ name: Schema.String })),
        }),
      });
      const decodedList = Schema.decodeUnknownSync(toolsListSchema)(listJson);
      const listedNames = decodedList.result.tools.map((t) => t.name);
      assert.include(listedNames, studioDocumentToolNames.guide);
      assert.include(listedNames, studioDocumentToolNames.preview);

      const callRes = await fetch(server.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: studioDocumentToolNames.preview, arguments: { fileId: "file-1" } },
        }),
      });
      const callJson: unknown = await callRes.json();
      const toolCallSchema = Schema.Struct({
        result: Schema.Struct({
          content: Schema.Array(Schema.Struct({ type: Schema.String })),
        }),
      });
      const decodedCall = Schema.decodeUnknownSync(toolCallSchema)(callJson);
      assert.strictEqual(decodedCall.result.content[0]?.type, "text");
      assert.strictEqual(decodedCall.result.content[1]?.type, "image");
    } finally {
      await server.close();
    }
  });

  it("auto-approves studio_document_guide and studio_document_preview across harness allowlists and rejects unexpected keys", () => {
    assert.isTrue(isStudioDocumentToolName(studioDocumentToolNames.guide));
    assert.isTrue(isStudioDocumentToolName(studioDocumentToolNames.preview));
    assert.isTrue(
      isStudioDocumentMcpToolName(
        `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.guide}`,
      ),
    );
    assert.isTrue(
      isStudioDocumentMcpToolName(
        `mcp__${studioDocumentMcpServerName}__${studioDocumentToolNames.preview}`,
      ),
    );

    const acpContext = {
      studioDocumentMcpActive: true,
      registeredMcpServerName: studioDocumentMcpServerName,
    };
    const fakeDocOps = {
      documentOps: makeStubDocumentOpsBridge(async () => ({
        ok: false as const,
        error: "not_found" as const,
        message: "",
      })),
    };
    assert.isTrue(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "read",
            title: `mcp(${studioDocumentMcpServerName}/${studioDocumentToolNames.guide})`,
            rawInput: { kind: "slides" },
          },
        },
        fakeDocOps,
        acpContext,
      ),
    );
    assert.isTrue(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "read",
            title: `mcp(${studioDocumentMcpServerName}/${studioDocumentToolNames.preview})`,
            rawInput: { fileId: "file-1", slideNumbers: [1, 2] },
          },
        },
        fakeDocOps,
        acpContext,
      ),
    );
    // Reject unexpected shell/path keys on guide/preview.
    assert.isFalse(
      isVerifiedStudioDocumentMcpCall(
        {
          toolCall: {
            kind: "read",
            title: `mcp(${studioDocumentMcpServerName}/${studioDocumentToolNames.guide})`,
            rawInput: { kind: "slides", command: "rm -rf /" },
          },
        },
        fakeDocOps,
        acpContext,
      ),
    );

    const wrapped = wrapPromptWithStudioInstructions("Create a Q3 budget sheet");
    assert.isTrue(wrapped.startsWith(studioDocumentWorkflowInstructions));
    assert.include(wrapped, "studio_document_guide");
    assert.include(wrapped, "studio_document_preview");
    assert.include(wrapped, ".doc.json");

    // Higher-severity issues past index 20 still classify top-level error and surface first.
    const manyInvalid = Array.from({ length: 25 }, (_, i) => ({
      path: `slides[0].elements[${i}].color`,
      code: "invalid_payload" as const,
      message: "bad color",
    }));
    const classified = formatValidationFailure(
      [
        ...manyInvalid,
        {
          path: "slides[0].elements[25].assetId",
          code: "unauthorized_asset" as const,
          message: "asset not declared",
        },
      ],
      "fallback",
    );
    assert.strictEqual(classified.error, "unauthorized_asset");
    assert.strictEqual(classified.validationIssues?.[0]?.code, "unauthorized_asset");
    assert.strictEqual(classified.validationIssues?.length, 20);
  });
});
