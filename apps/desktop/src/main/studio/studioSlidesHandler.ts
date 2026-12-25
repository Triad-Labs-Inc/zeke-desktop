import {
  checkStudioDeckOverflow,
  collectEnvelopeAndDeckCharts,
  collectReferencedSlideAssetIds,
  createDefaultStudioSlidesDeck,
  extractSlidesDeckFromEnvelope,
  renderStudioChartSvg,
  sanitizeDocumentFileStem,
  type StudioChartSpec,
  type StudioDocumentEnvelope,
  type StudioDocumentValidationIssue,
  studioMaxDocumentCharts,
  studioMaxDocumentDiagnosticItems,
  validateStudioSlidesDeck,
} from "@zeke/shared";
import { Effect } from "effect";
import { lstatIfExists } from "../../studio/fsHelpers.ts";
import { picturesLeftOut } from "../docFiles/downloadPictures.ts";
import {
  failDocOp,
  formatValidationFailure,
  type StudioDocumentKindHandler,
} from "./studioDocumentValidation.ts";
import { resolveStudioSlidesAssets } from "./studioSlidesAssets.ts";
import {
  computeSlidesCompanionSourceSha256,
  exportSlidesToPdfEffect,
  studioMaxCompanionPdfBytes,
  type StudioSlidesPdfPrinter,
  writeVerifiedCompanionPdfAsync,
} from "./studioSlidesPdfExport.ts";
import { exportSlidesToPptxEffect } from "./studioSlidesPptxExport.ts";
import {
  renderSlidesPreviewAsync,
  resolveRequestedPreviewSlideNumbers,
  type StudioSlidesPreviewRenderer,
} from "./studioSlidesPreview.ts";

/**
 * Main-process `StudioDocumentKindHandler` for Native Slides (`.slides.json`).
 *
 * - On `create`, synthesizes a clean 1-slide title deck when `doc.body?.deck`
 *   is omitted; preserves caller-supplied `doc.body.deck` verbatim for strict
 *   validation.
 * - Validates every `StudioSlidesDeck` against declared `doc.assets` and
 *   `doc.charts`, enforces combined chart limits (`studioMaxDocumentCharts`)
 *   and unique chart IDs across envelope + slides, and maps asset / limit /
 *   schema violations to typed `StudioDocumentFailureCode`s so the last good
 *   version is always preserved on failure.
 */

const findInlineSlideChart = (
  doc: StudioDocumentEnvelope,
  chartId?: string,
): StudioChartSpec | undefined => {
  const deck = extractSlidesDeckFromEnvelope(doc);
  if (deck === null) {
    return undefined;
  }
  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      if (el.kind === "chart" && el.chart !== undefined) {
        if (chartId === undefined || el.chart.id === chartId) {
          return el.chart;
        }
      }
    }
  }
  return undefined;
};

const normalizeSlidesBodyIfValid = (document: StudioDocumentEnvelope): StudioDocumentEnvelope => {
  if (
    document.body === undefined ||
    !("deck" in document.body) ||
    document.body.deck === undefined
  ) {
    return document;
  }
  const assetIds = new Set<string>(document.assets.map((asset) => asset.assetId));
  const chartIds = new Set<string>(document.charts.map((chart) => chart.id));
  for (const element of document.elements) {
    if (element.chart !== undefined) {
      chartIds.add(element.chart.id);
    }
  }
  const validated = validateStudioSlidesDeck(document.body.deck, { assetIds, chartIds });
  if (!validated.ok) {
    // Preserve raw payload so `validateEnvelope` reports the exact structured error code.
    return document;
  }
  return {
    ...document,
    body: {
      ...document.body,
      deck: validated.value,
    },
  };
};

const slidesGuideHint =
  'Call studio_document_guide({ kind: "slides" }) for the exact deck schema, theme tokens, and working JSON examples.';

export interface StudioSlidesHandlerOptions {
  readonly pdfPrinter?: StudioSlidesPdfPrinter;
  readonly previewRenderer?: StudioSlidesPreviewRenderer;
}

export const makeStudioSlidesHandler = (
  options?: StudioSlidesHandlerOptions,
): StudioDocumentKindHandler => ({
  kind: "slides",

  prepareEnvelope: ({ document }) => {
    const hasDeck =
      document.body !== undefined && "deck" in document.body && document.body.deck !== undefined;
    if (hasDeck) {
      return Effect.succeed({ ok: true as const, document: normalizeSlidesBodyIfValid(document) });
    }
    const synthesizedDeck = createDefaultStudioSlidesDeck(document.title);
    return Effect.succeed({
      ok: true as const,
      document: {
        ...document,
        body: {
          ...document.body,
          deck: synthesizedDeck,
        },
      },
    });
  },

  shownAssetIds: (document) => {
    const deck = extractSlidesDeckFromEnvelope(document);
    return deck === null ? new Set() : collectReferencedSlideAssetIds(deck);
  },

  applyKindPatch: ({ next }) =>
    Effect.succeed({ ok: true as const, document: normalizeSlidesBodyIfValid(next) }),

  validateEnvelope: (document) => {
    if (
      document.body === undefined ||
      !("deck" in document.body) ||
      document.body.deck === undefined
    ) {
      return failDocOp(
        "invalid_payload",
        `Slides document body must contain a deck. ${slidesGuideHint}`,
      );
    }

    const assetIds = new Set<string>(document.assets.map((asset) => asset.assetId));
    const seenChartIds = new Set<string>();
    let totalChartCount = 0;

    for (const chart of document.charts) {
      seenChartIds.add(chart.id);
      totalChartCount += 1;
    }
    for (const element of document.elements) {
      if (element.chart !== undefined) {
        seenChartIds.add(element.chart.id);
        totalChartCount += 1;
      }
    }

    const validated = validateStudioSlidesDeck(document.body.deck, {
      assetIds,
      chartIds: seenChartIds,
    });
    if (!validated.ok) {
      return formatValidationFailure(
        validated.issues,
        "Invalid slides deck payload.",
        slidesGuideHint,
      );
    }

    const extraIssues: Array<StudioDocumentValidationIssue> = [];
    for (let slideIdx = 0; slideIdx < validated.value.slides.length; slideIdx += 1) {
      const slide = validated.value.slides[slideIdx]!;
      for (let elIdx = 0; elIdx < slide.elements.length; elIdx += 1) {
        const el = slide.elements[elIdx]!;
        if (el.kind === "chart" && el.chart !== undefined) {
          totalChartCount += 1;
          if (totalChartCount > studioMaxDocumentCharts) {
            extraIssues.push({
              path: `slides[${slideIdx}].elements[${elIdx}].chart`,
              code: "limit_exceeded",
              message: `Slides document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
            });
          } else if (seenChartIds.has(el.chart.id)) {
            extraIssues.push({
              path: `slides[${slideIdx}].elements[${elIdx}].chart.id`,
              code: "invalid_payload",
              message: `Duplicate chart identifier "${el.chart.id}" in slides document.`,
            });
          } else {
            seenChartIds.add(el.chart.id);
          }
        }
      }
    }
    if (extraIssues.length > 0) {
      return formatValidationFailure(
        extraIssues,
        "Invalid slides chart declarations.",
        slidesGuideHint,
      );
    }

    return { ok: true as const };
  },

  computeDiagnostics: (document) => {
    const deck = extractSlidesDeckFromEnvelope(document);
    if (deck === null) {
      return undefined;
    }
    const overflow = checkStudioDeckOverflow(deck);
    return {
      kind: "slides",
      slideCount: deck.slides.length,
      overflowIssueCount: overflow.length,
      overflowIssues: overflow.slice(0, studioMaxDocumentDiagnosticItems),
    };
  },

  preparePreview: ({ scope, document, file, version, request, store, directories }) =>
    Effect.gen(function* () {
      const deck = extractSlidesDeckFromEnvelope(document);
      if (deck === null) {
        return () =>
          Effect.succeed(
            failDocOp("invalid_payload", "Slides document does not contain a valid deck."),
          );
      }
      const selection = resolveRequestedPreviewSlideNumbers(
        deck.slides.length,
        request.slideNumbers,
      );
      if (!selection.ok) {
        return () => Effect.succeed(failDocOp("invalid_payload", selection.message));
      }
      const charts = collectEnvelopeAndDeckCharts(document, deck);
      const resolvedAssets = yield* resolveStudioSlidesAssets({
        store,
        directories,
        scope,
        envelope: document,
        deck,
        include: "used",
      });
      return () =>
        Effect.tryPromise({
          try: () =>
            renderSlidesPreviewAsync({
              fileId: file.fileId,
              versionId: version.versionId,
              versionNumber: version.versionNumber,
              title: document.title,
              deck,
              charts,
              resolvedAssets,
              slideNumbers: selection.slideNumbers,
              ...(options?.previewRenderer !== undefined
                ? { renderer: options.previewRenderer }
                : {}),
            }),
          catch: (error) =>
            failDocOp(
              "storage_error",
              error instanceof Error && error.message.length > 0
                ? error.message
                : "Could not render slides preview.",
            ),
        }).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((failure) => Effect.succeed(failure)),
        );
    }),

  prepareExport: ({ scope, document, file, version, format, store, directories }) => {
    if (format !== "pdf" && format !== "pptx") {
      return Effect.succeed(undefined);
    }
    return Effect.gen(function* () {
      const deck = extractSlidesDeckFromEnvelope(document);
      if (deck === null) {
        return () =>
          Effect.succeed(
            failDocOp("invalid_payload", "Slides document does not contain a valid deck."),
          );
      }
      const charts = collectEnvelopeAndDeckCharts(document, deck);
      const resolvedAssets = yield* resolveStudioSlidesAssets({
        store,
        directories,
        scope,
        envelope: document,
        deck,
        include: "used",
      });

      const missing = [...collectReferencedSlideAssetIds(deck)].filter(
        (assetId) => !Object.hasOwn(resolvedAssets, assetId),
      ).length;
      const warnings = missing === 0 ? {} : { warnings: picturesLeftOut(missing) };

      if (format === "pptx") {
        return () =>
          exportSlidesToPptxEffect({
            title: document.title,
            deck,
            charts,
            resolvedAssets,
          }).pipe(
            Effect.map((data) => {
              const contentBase64 = Buffer.from(data.bytes).toString("base64");
              return {
                ok: true as const,
                data: {
                  fileId: file.fileId,
                  versionId: version.versionId,
                  versionNumber: version.versionNumber,
                  format: "pptx" as const,
                  mimeType:
                    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                  fileName: data.fileName,
                  encoding: "base64" as const,
                  contentBase64,
                  byteLength: data.bytes.byteLength,
                  ...warnings,
                },
              };
            }),
            Effect.catch((error) => Effect.succeed(failDocOp(error.code, error.message))),
          );
      }

      const previewsDir = yield* directories
        .ensurePreviewsDir(scope)
        .pipe(Effect.orElseSucceed(() => null));

      return () =>
        exportSlidesToPdfEffect({
          title: document.title,
          file,
          version,
          deck,
          charts,
          resolvedAssets,
          ...(options?.pdfPrinter !== undefined ? { printer: options.pdfPrinter } : {}),
        }).pipe(
          Effect.flatMap((data) =>
            Effect.gen(function* () {
              if (previewsDir !== null && data.bytes.byteLength <= studioMaxCompanionPdfBytes) {
                yield* Effect.tryPromise({
                  try: async () => {
                    const dirStat = lstatIfExists(previewsDir);
                    if (
                      dirStat !== undefined &&
                      !dirStat.isSymbolicLink() &&
                      dirStat.isDirectory()
                    ) {
                      await writeVerifiedCompanionPdfAsync({
                        previewsDir,
                        studioRoot: directories.studioRoot,
                        provenance: {
                          ...data.provenance,
                          sourceSha256: computeSlidesCompanionSourceSha256(
                            data.provenance.sourceSha256,
                            resolvedAssets,
                          ),
                        },
                        pdfBytes: data.bytes,
                      });
                    }
                  },
                  catch: () => undefined,
                }).pipe(Effect.orElseSucceed(() => undefined));
              }
              const contentBase64 = Buffer.from(data.bytes).toString("base64");
              return {
                ok: true as const,
                data: {
                  fileId: file.fileId,
                  versionId: version.versionId,
                  versionNumber: version.versionNumber,
                  format: "pdf" as const,
                  mimeType: "application/pdf",
                  fileName: data.fileName,
                  encoding: "base64" as const,
                  contentBase64,
                  byteLength: data.bytes.byteLength,
                  ...warnings,
                },
              };
            }),
          ),
          Effect.catch((error) => Effect.succeed(failDocOp(error.code, error.message))),
        );
    });
  },

  exportDocument: ({ document, file, version, format, chartId }) => {
    if (format !== "svg") {
      return Effect.succeed(undefined);
    }
    // Let default handler serve top-level / element charts first; fall back to inline slide charts.
    const hasTopLevel =
      chartId !== undefined
        ? document.charts.some((c) => c.id === chartId) ||
          document.elements.some((e) => e.chart?.id === chartId)
        : document.charts.length > 0 || document.elements.some((e) => e.chart !== undefined);
    if (hasTopLevel) {
      return Effect.succeed(undefined);
    }
    const inlineChart = findInlineSlideChart(document, chartId);
    if (inlineChart === undefined) {
      return Effect.succeed(undefined);
    }
    const svg = renderStudioChartSvg(inlineChart);
    const stem = sanitizeDocumentFileStem(document.title);
    const safeChartStem = sanitizeDocumentFileStem(inlineChart.id);
    return Effect.succeed({
      ok: true as const,
      data: {
        fileId: file.fileId,
        versionId: version.versionId,
        versionNumber: version.versionNumber,
        format: "svg" as const,
        mimeType: "image/svg+xml",
        fileName: `${stem}-${safeChartStem}.svg`,
        encoding: "utf8" as const,
        contentUtf8: svg,
        byteLength: Buffer.byteLength(svg, "utf8"),
      },
    });
  },
});
