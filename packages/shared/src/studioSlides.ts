import { isValidStudioChartHexColor, type StudioChartSpec } from "./studioCharts.ts";
import type { StudioDocumentEnvelope } from "./studioDocumentContracts.ts";
import {
  isPlainObject,
  isSafeAssetRefId,
  isSafeIdString,
  isXmlSafeString,
  validateSlideElement,
} from "./studioSlidesElementValidation.ts";
import {
  defaultStudioSlideTheme,
  studioMaxElementsPerSlide,
  studioMaxSlideFontFamilyLength,
  studioMaxSlideNotesLength,
  studioMaxSlides,
  studioMaxSlideTitleLength,
  type StudioSlide,
  type StudioSlideBackground,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlideLayoutId,
  studioSlideLayoutIds,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlidesValidationIssue,
  type StudioSlidesValidationIssueCode,
  type StudioSlidesValidationResult,
  type StudioSlideTheme,
  studioSlideWidth,
  type ValidateStudioSlidesOptions,
} from "./studioSlidesTypes.ts";

export {
  estimateStudioSlideTextWidth,
  layoutStudioSlideText,
  studioSlideFontCss,
  studioSlideFontWeightNumber,
  studioSlideParagraphsFromPlainText,
  studioSlideTextAnchor,
  type StudioSlideTextLayout,
  type StudioSlideTextLayoutLine,
  studioSlideTextLineStarts,
  type StudioSlideTextMetrics,
  studioSlideTextMetrics,
  type StudioSlideTextSegment,
  wrapStudioSlideText,
} from "./studioSlidesTextLayout.ts";
export { type StudioSlidesDeckV1, type StudioSlideTextElementV1 } from "./studioSlidesMigration.ts";
export {
  canonicalSlideJson,
  checkStudioDeckOverflow,
  checkStudioSlideOverflow,
  computeStudioTableRowHeights,
  createDefaultStudioSlidesDeck,
  defaultStudioSlideTheme,
  hashStudioSlide,
  replaceSlideInDeck,
  resolveStudioTableColumnWidths,
  studioMaxElementsPerSlide,
  studioMaxSlideAltLength,
  studioMaxSlideCellLength,
  studioMaxSlideFontFamilyLength,
  studioMaxSlideIdLength,
  studioMaxSlideImageBytes,
  studioSlideImageMimeTypes,
  studioSlideImageRefusals,
  studioMaxSlideImageCrop,
  studioMaxSlideNotesLength,
  studioMaxSlides,
  studioMaxSlideTextLength,
  studioMaxSlideTextParagraphs,
  studioMaxSlideTextRuns,
  studioMaxSlideTitleLength,
  studioMaxTableCols,
  studioMaxTableRows,
  type StudioSlide,
  type StudioSlideBackground,
  type StudioSlideChartElement,
  type StudioSlideElement,
  type StudioSlideElementBase,
  type StudioSlideElementKind,
  studioSlideElementKinds,
  type StudioSlideFontFamily,
  studioSlideFontFamilies,
  type StudioSlideFontWeight,
  studioSlideFontWeights,
  studioSlideHeight,
  type StudioSlideImageCrop,
  type StudioSlideImageElement,
  type StudioSlideImageFit,
  studioSlideImageFits,
  type StudioSlideLayoutId,
  studioSlideLayoutIds,
  type StudioSlideOverflowIssue,
  type StudioSlideOverflowKind,
  type StudioSlideOverflowSeverity,
  type StudioSlidesDeck,
  type StudioSlideShapeElement,
  type StudioSlideShapeKind,
  studioSlideShapeKinds,
  type StudioSlideShapeLabel,
  studioSlidesSchemaVersion,
  type StudioSlidesValidationIssue,
  type StudioSlidesValidationIssueCode,
  type StudioSlidesValidationResult,
  type StudioSlideTableBorders,
  studioSlideTableBorders,
  studioSlideTableCellPadding,
  studioSlideTableCornerRadius,
  studioSlideTableDefaultFontSize,
  studioSlideTableLineHeight,
  type StudioSlideTableElement,
  type StudioSlideTextAlign,
  studioSlideTextAligns,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
  type StudioSlideTextRun,
  type StudioSlideTheme,
  type StudioSlideVerticalAlign,
  studioSlideVerticalAligns,
  studioSlideWidth,
  type ValidateStudioSlidesOptions,
} from "./studioSlidesTypes.ts";

export {
  checkStudioSlidesExportBudget,
  formatStudioCompanionPdfMarker,
  isSafeStudioRasterDataUrl,
  parseStudioCompanionPdfMarker,
  renderStudioSlidesPrintHtml,
  type RenderStudioSlidesPrintHtmlArgs,
  renderStudioSlideSvg,
  type RenderStudioSlideSvgArgs,
  safeStudioRasterDataUrlPattern,
  type StudioCompanionPdfProvenance,
  studioCompanionPdfProvenanceVersion,
  type StudioCompanionPdfVerificationFailureReason,
  type StudioCompanionPdfVerificationResult,
  type StudioSlideResolvedAsset,
  studioMaxSlidesExportChartDataPoints,
  studioMaxSlidesExportChartInstances,
  studioMaxSlidesExportTableCells,
  type StudioSlidesExportBudgetResult,
  StudioSlidesPrintLimitError,
  verifyCompanionPdfProvenance,
} from "./studioSlidesSvg.ts";

/**
 * Strictly validates an untrusted Native Slides deck IR with bounded limits,
 * canonical 1280×720 canvas, unique slide/element IDs, XML-safe strings, valid
 * `#RRGGBB` colors, scoped `assetId` / `chartId` references, and inline charts.
 */
export const validateStudioSlidesDeck = (
  input: unknown,
  options?: ValidateStudioSlidesOptions,
): StudioSlidesValidationResult => {
  const issues: Array<StudioSlidesValidationIssue> = [];
  const push = (path: string, code: StudioSlidesValidationIssueCode, message: string) => {
    issues.push({ path, code, message });
  };

  if (!isPlainObject(input)) {
    return {
      ok: false,
      issues: [{ path: "", code: "invalid_payload", message: "Slides deck must be an object." }],
    };
  }

  // Version 1 decks are accepted; their text boxes are migrated one by one.
  if (input.schemaVersion !== 1 && input.schemaVersion !== studioSlidesSchemaVersion) {
    push(
      "schemaVersion",
      "invalid_payload",
      `Slides deck schemaVersion must be ${studioSlidesSchemaVersion} (version 1 decks are migrated).`,
    );
  }
  if (input.width !== studioSlideWidth) {
    push("width", "invalid_payload", `Slides deck width must be ${studioSlideWidth}.`);
  }
  if (input.height !== studioSlideHeight) {
    push("height", "invalid_payload", `Slides deck height must be ${studioSlideHeight}.`);
  }

  let theme: StudioSlideTheme = { ...defaultStudioSlideTheme };
  if (input.theme !== undefined) {
    if (!isPlainObject(input.theme)) {
      push("theme", "invalid_payload", "Slides deck theme must be an object.");
    } else {
      const t = input.theme;
      const colorKeys = [
        "background",
        "surface",
        "foreground",
        "mutedForeground",
        "accent",
        "border",
      ] as const;
      const resolvedColors: Record<(typeof colorKeys)[number], string> = {
        background: defaultStudioSlideTheme.background,
        surface: defaultStudioSlideTheme.surface,
        foreground: defaultStudioSlideTheme.foreground,
        mutedForeground: defaultStudioSlideTheme.mutedForeground,
        accent: defaultStudioSlideTheme.accent,
        border: defaultStudioSlideTheme.border,
      };
      for (const key of colorKeys) {
        const val = t[key];
        if (val !== undefined) {
          if (!isValidStudioChartHexColor(val)) {
            push(`theme.${key}`, "invalid_payload", `theme.${key} must be a #RRGGBB hex color.`);
          } else {
            resolvedColors[key] = val;
          }
        }
      }
      const fontKeys = ["sansFont", "serifFont", "monoFont"] as const;
      const resolvedFonts: Record<(typeof fontKeys)[number], string> = {
        sansFont: defaultStudioSlideTheme.sansFont,
        serifFont: defaultStudioSlideTheme.serifFont,
        monoFont: defaultStudioSlideTheme.monoFont,
      };
      for (const key of fontKeys) {
        const val = t[key];
        if (val !== undefined) {
          if (
            !isXmlSafeString(val) ||
            val.trim().length === 0 ||
            val.length > studioMaxSlideFontFamilyLength
          ) {
            push(
              `theme.${key}`,
              "invalid_payload",
              `theme.${key} must be a non-empty XML-safe string (max ${studioMaxSlideFontFamilyLength} chars).`,
            );
          } else {
            resolvedFonts[key] = val;
          }
        }
      }
      theme = { ...resolvedColors, ...resolvedFonts };
    }
  }

  const rawSlides = input.slides;
  const validatedSlides: Array<StudioSlide> = [];
  const seenSlideIds = new Set<string>();
  const seenElementIds = new Set<string>();
  const seenInlineChartIds = new Set<string>();
  const pendingChartRefs: Array<{ readonly path: string; readonly chartId: string }> = [];

  if (!Array.isArray(rawSlides)) {
    push("slides", "invalid_payload", "Slides deck must contain a slides array.");
  } else if (rawSlides.length === 0) {
    push("slides", "invalid_payload", "Slides deck must contain at least one slide.");
  } else if (rawSlides.length > studioMaxSlides) {
    push("slides", "limit_exceeded", `Slides deck exceeds maximum of ${studioMaxSlides} slides.`);
  } else {
    const elCtx = {
      push,
      seenElementIds,
      seenInlineChartIds,
      pendingChartRefs,
      ...(options !== undefined ? { options } : {}),
    };
    for (let sIdx = 0; sIdx < rawSlides.length; sIdx += 1) {
      const rawSlide: unknown = rawSlides[sIdx];
      const slidePath = `slides[${sIdx}]`;
      if (!isPlainObject(rawSlide)) {
        push(slidePath, "invalid_payload", "Slide entry must be an object.");
        continue;
      }

      let slideId = "";
      if (!isSafeIdString(rawSlide.id)) {
        push(`${slidePath}.id`, "invalid_payload", "Slide id must be a valid safe identifier.");
      } else if (seenSlideIds.has(rawSlide.id)) {
        push(`${slidePath}.id`, "invalid_payload", `Duplicate slide id "${rawSlide.id}".`);
      } else {
        slideId = rawSlide.id;
        seenSlideIds.add(slideId);
      }

      let slideTitle: string | undefined;
      if (rawSlide.title !== undefined) {
        if (!isXmlSafeString(rawSlide.title)) {
          push(`${slidePath}.title`, "invalid_payload", "Slide title must be an XML-safe string.");
        } else if (rawSlide.title.length > studioMaxSlideTitleLength) {
          push(
            `${slidePath}.title`,
            "limit_exceeded",
            `Slide title exceeds ${studioMaxSlideTitleLength} characters.`,
          );
        } else {
          slideTitle = rawSlide.title;
        }
      }

      let slideNotes: string | undefined;
      if (rawSlide.notes !== undefined) {
        if (!isXmlSafeString(rawSlide.notes)) {
          push(`${slidePath}.notes`, "invalid_payload", "Slide notes must be an XML-safe string.");
        } else if (rawSlide.notes.length > studioMaxSlideNotesLength) {
          push(
            `${slidePath}.notes`,
            "limit_exceeded",
            `Slide notes exceed ${studioMaxSlideNotesLength} characters.`,
          );
        } else {
          slideNotes = rawSlide.notes;
        }
      }

      let layout: StudioSlideLayoutId | undefined;
      if (rawSlide.layout !== undefined) {
        const known = studioSlideLayoutIds.find((id) => id === rawSlide.layout);
        if (known === undefined) {
          push(`${slidePath}.layout`, "invalid_payload", "Slide layout is not a known layout.");
        } else {
          layout = known;
        }
      }

      let background: StudioSlideBackground | undefined;
      if (rawSlide.background !== undefined) {
        if (!isPlainObject(rawSlide.background)) {
          push(`${slidePath}.background`, "invalid_payload", "Slide background must be an object.");
        } else {
          const bg = rawSlide.background;
          let bgColor: string | undefined;
          let bgAssetId: string | undefined;
          if (bg.color !== undefined) {
            if (!isValidStudioChartHexColor(bg.color)) {
              push(
                `${slidePath}.background.color`,
                "invalid_payload",
                "Slide background color must be a #RRGGBB hex string.",
              );
            } else {
              bgColor = bg.color;
            }
          }
          if (bg.assetId !== undefined) {
            if (!isSafeAssetRefId(bg.assetId)) {
              push(
                `${slidePath}.background.assetId`,
                "unauthorized_asset",
                "Slide background assetId must reference a safe workspace asset ID.",
              );
            } else if (options?.assetIds !== undefined && !options.assetIds.has(bg.assetId)) {
              push(
                `${slidePath}.background.assetId`,
                "unauthorized_asset",
                `Slide background references undeclared asset "${bg.assetId}".`,
              );
            } else {
              bgAssetId = bg.assetId;
            }
          }
          background = {
            ...(bgColor !== undefined ? { color: bgColor } : {}),
            ...(bgAssetId !== undefined ? { assetId: bgAssetId } : {}),
          };
        }
      }

      const rawElements = rawSlide.elements;
      const validatedElements: Array<StudioSlideElement> = [];
      if (!Array.isArray(rawElements)) {
        push(`${slidePath}.elements`, "invalid_payload", "Slide elements must be an array.");
      } else if (rawElements.length > studioMaxElementsPerSlide) {
        push(
          `${slidePath}.elements`,
          "limit_exceeded",
          `Slide "${slideId || sIdx}" exceeds maximum of ${studioMaxElementsPerSlide} elements.`,
        );
      } else {
        for (let eIdx = 0; eIdx < rawElements.length; eIdx += 1) {
          const el = validateSlideElement(
            rawElements[eIdx],
            `${slidePath}.elements[${eIdx}]`,
            elCtx,
          );
          if (el !== null) {
            validatedElements.push(el);
          }
        }
      }

      validatedSlides.push({
        id: slideId,
        ...(slideTitle !== undefined ? { title: slideTitle } : {}),
        ...(layout !== undefined ? { layout } : {}),
        ...(background !== undefined ? { background } : {}),
        ...(slideNotes !== undefined ? { notes: slideNotes } : {}),
        elements: validatedElements,
      });
    }
  }

  if (options?.chartIds !== undefined) {
    for (const ref of pendingChartRefs) {
      if (!options.chartIds.has(ref.chartId) && !seenInlineChartIds.has(ref.chartId)) {
        push(
          ref.path,
          "invalid_payload",
          `Chart element references unknown chart "${ref.chartId}".`,
        );
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      schemaVersion: studioSlidesSchemaVersion,
      width: studioSlideWidth,
      height: studioSlideHeight,
      theme,
      slides: validatedSlides,
    },
  };
};

/**
 * Checks one slide, which may come from outside, as a deck would, without the
 * rest of the deck. Asset and chart references are checked when the deck is saved.
 */
export const validateStudioSlide = (
  slide: unknown,
):
  | { readonly ok: true; readonly slide: StudioSlide }
  | { readonly ok: false; readonly message: string } => {
  const result = validateStudioSlidesDeck({
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: defaultStudioSlideTheme,
    slides: [slide],
  });
  if (!result.ok) {
    return { ok: false, message: result.issues[0]?.message ?? "That change is not valid." };
  }
  return { ok: true, slide: result.value.slides[0]! };
};

/**
 * Extracts and validates the `StudioSlidesDeck` stored in `envelope.body?.deck`,
 * verifying `assetId` and `chartId` references against the envelope's declared
 * `assets` and `charts`. Returns `null` if missing or invalid.
 */
export const extractSlidesDeckFromEnvelope = (
  envelope: StudioDocumentEnvelope,
): StudioSlidesDeck | null => {
  if (envelope.kind !== "slides" || envelope.body === undefined || !("deck" in envelope.body)) {
    return null;
  }
  const assetIds = new Set<string>(envelope.assets.map((asset) => asset.assetId));
  const chartIds = new Set<string>(envelope.charts.map((chart) => chart.id));
  for (const el of envelope.elements) {
    if (el.chart !== undefined) {
      chartIds.add(el.chart.id);
    }
  }
  const validated = validateStudioSlidesDeck(envelope.body.deck, { assetIds, chartIds });
  return validated.ok ? validated.value : null;
};

/**
 * Collects all `assetId` references actively used by a validated slides deck
 * (slide backgrounds and image elements).
 */
export const collectReferencedSlideAssetIds = (deck: StudioSlidesDeck): ReadonlySet<string> => {
  const referenced = new Set<string>();
  for (const slide of deck.slides) {
    if (slide.background?.assetId !== undefined) {
      referenced.add(slide.background.assetId);
    }
    for (const el of slide.elements) {
      if (el.kind === "image") {
        referenced.add(el.assetId);
      }
    }
  }
  return referenced;
};

/**
 * Collects every `StudioChartSpec` defined across `envelope.charts`,
 * `envelope.elements[*].chart`, and inline `deck.slides[*].elements[*].chart`,
 * deduplicated by `id` in deterministic order.
 */
export const collectEnvelopeAndDeckCharts = (
  envelope: StudioDocumentEnvelope,
  deck: StudioSlidesDeck,
): ReadonlyArray<StudioChartSpec> => {
  const byId = new Map<string, StudioChartSpec>();
  for (const chart of envelope.charts) {
    if (!byId.has(chart.id)) {
      byId.set(chart.id, chart);
    }
  }
  for (const element of envelope.elements) {
    if (element.chart !== undefined && !byId.has(element.chart.id)) {
      byId.set(element.chart.id, element.chart);
    }
  }
  for (const slide of deck.slides) {
    for (const element of slide.elements) {
      if (element.kind === "chart" && element.chart !== undefined && !byId.has(element.chart.id)) {
        byId.set(element.chart.id, element.chart);
      }
    }
  }
  return [...byId.values()];
};
