import {
  isValidStudioChartHexColor,
  type StudioChartSpec,
  validateStudioChartSpec,
} from "./studioCharts.ts";
import { isSafeDocumentId } from "./studioDocumentContracts.ts";
import { studioMaxObjectSize } from "./studioSlidesGeometry.ts";
import { studioSlideParagraphsFromTextV1 } from "./studioSlidesMigration.ts";
import { sameStudioSlideTextFormat } from "./studioSlidesTextLayout.ts";
import {
  studioMaxSlideAltLength,
  studioMaxSlideBulletsV1,
  studioMaxSlideImageCrop,
  studioMaxSlideCellLength,
  studioMaxSlideTextLength,
  studioMaxSlideTextParagraphs,
  studioMaxSlideTextRuns,
  studioMaxTableCols,
  studioMaxTableRows,
  type StudioSlideChartElement,
  type StudioSlideElement,
  type StudioSlideElementBase,
  type StudioSlideFontFamily,
  studioSlideFontFamilies,
  type StudioSlideFontWeight,
  studioSlideFontWeights,
  studioSlideHeight,
  type StudioSlideImageCrop,
  type StudioSlideImageElement,
  type StudioSlideImageFit,
  studioSlideImageFits,
  studioSlideTableBorders,
  type StudioSlideShapeElement,
  type StudioSlideShapeKind,
  studioSlideShapeKinds,
  type StudioSlideShapeLabel,
  type StudioSlidesValidationIssueCode,
  type StudioSlideTableBorders,
  type StudioSlideTableElement,
  type StudioSlideTextAlign,
  studioSlideTextAligns,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
  type StudioSlideTextRun,
  type StudioSlideVerticalAlign,
  studioSlideVerticalAligns,
  studioSlideWidth,
  type ValidateStudioSlidesOptions,
} from "./studioSlidesTypes.ts";
import { isWellFormedText } from "./wellFormedText.ts";

const fontFamilySet: ReadonlySet<string> = new Set(studioSlideFontFamilies);
const textAlignSet: ReadonlySet<string> = new Set(studioSlideTextAligns);
const verticalAlignSet: ReadonlySet<string> = new Set(studioSlideVerticalAligns);
const fontWeightSet: ReadonlySet<string> = new Set(studioSlideFontWeights);
const shapeKindSet: ReadonlySet<string> = new Set(studioSlideShapeKinds);
const imageFitSet: ReadonlySet<string> = new Set(studioSlideImageFits);
const tableBordersSet: ReadonlySet<string> = new Set(studioSlideTableBorders);
const isTableBorders = (value: unknown): value is StudioSlideTableBorders =>
  typeof value === "string" && tableBordersSet.has(value);

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isFiniteInRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

export const isSafeIdString = (value: unknown): value is string =>
  typeof value === "string" && isSafeDocumentId(value);

/** A UTF-16 code unit XML refuses: control characters but tab and line breaks, U+FFFE, U+FFFF. */
export const isXmlDisallowedCodeUnit = (code: number): boolean =>
  code <= 0x08 ||
  code === 0x0b ||
  code === 0x0c ||
  (code >= 0x0e && code <= 0x1f) ||
  code === 0xfffe ||
  code === 0xffff;

const hasXmlDisallowedChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (isXmlDisallowedCodeUnit(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
};

export const isXmlSafeString = (value: unknown): value is string =>
  typeof value === "string" && isWellFormedText(value) && !hasXmlDisallowedChar(value);

const disallowedAssetRefPattern =
  /(?:^\s*(?:file|https?|data|javascript|vbscript|blob|ftp):|[/\\]|\.\.|\0)/i;

export const isSafeAssetRefId = (value: unknown): value is string =>
  isSafeIdString(value) && !disallowedAssetRefPattern.test(value);

const isFontFamily = (v: unknown): v is StudioSlideFontFamily =>
  typeof v === "string" && fontFamilySet.has(v);
const isTextAlign = (v: unknown): v is StudioSlideTextAlign =>
  typeof v === "string" && textAlignSet.has(v);
const isVerticalAlign = (v: unknown): v is StudioSlideVerticalAlign =>
  typeof v === "string" && verticalAlignSet.has(v);
const isFontWeight = (v: unknown): v is StudioSlideFontWeight =>
  typeof v === "string" && fontWeightSet.has(v);
const isShapeKind = (v: unknown): v is StudioSlideShapeKind =>
  typeof v === "string" && shapeKindSet.has(v);
const isImageFit = (v: unknown): v is StudioSlideImageFit =>
  typeof v === "string" && imageFitSet.has(v);

export interface ElementValidationContext {
  readonly push: (path: string, code: StudioSlidesValidationIssueCode, message: string) => void;
  readonly seenElementIds: Set<string>;
  readonly seenInlineChartIds: Set<string>;
  readonly pendingChartRefs: Array<{ readonly path: string; readonly chartId: string }>;
  readonly options?: ValidateStudioSlidesOptions | undefined;
}

const validateElementBase = (
  rawEl: Record<string, unknown>,
  elPath: string,
  ctx: ElementValidationContext,
): StudioSlideElementBase => {
  const { push, seenElementIds } = ctx;
  let elId = "";
  if (!isSafeIdString(rawEl.id)) {
    push(`${elPath}.id`, "invalid_payload", "Element id must be a valid safe identifier.");
  } else if (seenElementIds.has(rawEl.id)) {
    push(`${elPath}.id`, "invalid_payload", `Duplicate element id "${rawEl.id}" in slides deck.`);
  } else {
    elId = rawEl.id;
    seenElementIds.add(elId);
  }

  const isLineShape = rawEl.kind === "shape" && rawEl.shape === "line";
  const x = rawEl.x;
  const y = rawEl.y;
  const width = rawEl.width;
  const height = rawEl.height;

  if (!isFiniteInRange(x, -studioSlideWidth, studioSlideWidth * 2)) {
    push(`${elPath}.x`, "invalid_payload", "Element x coordinate must be a finite bounded number.");
  }
  if (!isFiniteInRange(y, -studioSlideHeight, studioSlideHeight * 2)) {
    push(`${elPath}.y`, "invalid_payload", "Element y coordinate must be a finite bounded number.");
  }
  if (isLineShape) {
    if (!isFiniteInRange(width, 0, studioMaxObjectSize.width)) {
      push(
        `${elPath}.width`,
        "invalid_payload",
        "Line width must be a finite non-negative number.",
      );
    }
    if (!isFiniteInRange(height, 0, studioMaxObjectSize.height)) {
      push(
        `${elPath}.height`,
        "invalid_payload",
        "Line height must be a finite non-negative number.",
      );
    }
    if (typeof width === "number" && typeof height === "number" && width === 0 && height === 0) {
      push(`${elPath}.width`, "invalid_payload", "Line element must have non-zero length.");
    }
  } else {
    if (!isFiniteInRange(width, 1, studioMaxObjectSize.width)) {
      push(`${elPath}.width`, "invalid_payload", "Element width must be a positive finite number.");
    }
    if (!isFiniteInRange(height, 1, studioMaxObjectSize.height)) {
      push(
        `${elPath}.height`,
        "invalid_payload",
        "Element height must be a positive finite number.",
      );
    }
  }

  let rotation: number | undefined;
  if (rawEl.rotation !== undefined) {
    if (!isFiniteInRange(rawEl.rotation, -360, 360)) {
      push(
        `${elPath}.rotation`,
        "invalid_payload",
        "Element rotation must be between -360 and 360.",
      );
    } else {
      rotation = rawEl.rotation;
    }
  }

  let opacity: number | undefined;
  if (rawEl.opacity !== undefined) {
    if (!isFiniteInRange(rawEl.opacity, 0, 1)) {
      push(`${elPath}.opacity`, "invalid_payload", "Element opacity must be between 0 and 1.");
    } else {
      opacity = rawEl.opacity;
    }
  }

  let zIndex: number | undefined;
  if (rawEl.zIndex !== undefined) {
    if (!isFiniteInRange(rawEl.zIndex, -1000, 1000) || !Number.isInteger(rawEl.zIndex)) {
      push(
        `${elPath}.zIndex`,
        "invalid_payload",
        "Element zIndex must be an integer in [-1000, 1000].",
      );
    } else {
      zIndex = rawEl.zIndex;
    }
  }

  let groupId: string | undefined;
  if (rawEl.groupId !== undefined) {
    if (!isSafeIdString(rawEl.groupId)) {
      push(`${elPath}.groupId`, "invalid_payload", "Element groupId is invalid.");
    } else {
      groupId = rawEl.groupId;
    }
  }

  return {
    id: elId,
    x: typeof x === "number" ? x : 0,
    y: typeof y === "number" ? y : 0,
    width: typeof width === "number" ? width : 1,
    height: typeof height === "number" ? height : 1,
    ...(rotation !== undefined ? { rotation } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(zIndex !== undefined ? { zIndex } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
  };
};

const lineBreakPattern = /[\r\n]/;

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Checks version 1 text against version 1's types and limits, then migrates it. */
const migrateCheckedVersion1Text = (
  rawEl: Record<string, unknown>,
  elPath: string,
  push: ElementValidationContext["push"],
): ReadonlyArray<StudioSlideTextParagraph> | null => {
  const { text, bullets = [] } = rawEl;
  if (rawEl.paragraphs !== undefined) {
    push(
      `${elPath}.paragraphs`,
      "invalid_payload",
      "Use paragraphs, or text and bullets, not both.",
    );
    return null;
  }
  if (typeof text !== "string") {
    push(`${elPath}.text`, "invalid_payload", "Text element text must be a string.");
    return null;
  }
  // The count comes first so the scan below stays bounded.
  if (Array.isArray(bullets) && bullets.length > studioMaxSlideBulletsV1) {
    push(
      `${elPath}.bullets`,
      "limit_exceeded",
      `Text element exceeds maximum of ${studioMaxSlideBulletsV1} bullets.`,
    );
    return null;
  }
  if (!isStringArray(bullets)) {
    push(
      `${elPath}.bullets`,
      "invalid_payload",
      "Text element bullets must be an array of strings.",
    );
    return null;
  }
  const chars = bullets.reduce((total, bullet) => total + bullet.length, text.length);
  if (chars > studioMaxSlideTextLength) {
    push(
      `${elPath}.text`,
      "limit_exceeded",
      `Combined text and bullets exceed ${studioMaxSlideTextLength} characters.`,
    );
    return null;
  }
  return studioSlideParagraphsFromTextV1(text, bullets);
};

/**
 * Validates rich text, migrating version 1 text first. Drops empty runs and merges neighbouring runs
 * with the same format, so equal text always has one stored form.
 */
const validateTextParagraphs = (
  rawEl: Record<string, unknown>,
  elPath: string,
  push: ElementValidationContext["push"],
): ReadonlyArray<StudioSlideTextParagraph> => {
  const isVersion1 = rawEl.text !== undefined || rawEl.bullets !== undefined;
  const version1 = isVersion1 ? migrateCheckedVersion1Text(rawEl, elPath, push) : undefined;
  if (version1 === null) {
    return [];
  }
  const rawParagraphs = version1 ?? rawEl.paragraphs;
  if (!Array.isArray(rawParagraphs)) {
    push(
      `${elPath}.paragraphs`,
      "invalid_payload",
      "Text element paragraphs must be an array of { runs: [{ text, bold?, italic?, underline?, color? }], bullet? }.",
    );
    return [];
  }
  if (rawParagraphs.length > studioMaxSlideTextParagraphs) {
    push(
      `${elPath}.paragraphs`,
      "limit_exceeded",
      `Text element exceeds maximum of ${studioMaxSlideTextParagraphs} paragraphs.`,
    );
    return [];
  }
  const paragraphs: Array<StudioSlideTextParagraph> = [];
  let totalChars = 0;
  let totalRuns = 0;
  for (let pIdx = 0; pIdx < rawParagraphs.length; pIdx += 1) {
    const rawParagraph: unknown = rawParagraphs[pIdx];
    const pPath = `${elPath}.paragraphs[${pIdx}]`;
    if (!isPlainObject(rawParagraph) || !Array.isArray(rawParagraph.runs)) {
      push(pPath, "invalid_payload", "Paragraph must be an object with a runs array.");
      continue;
    }
    if (rawParagraph.bullet !== undefined && typeof rawParagraph.bullet !== "boolean") {
      push(`${pPath}.bullet`, "invalid_payload", "Paragraph bullet must be a boolean.");
    }
    totalRuns += rawParagraph.runs.length;
    if (totalRuns > studioMaxSlideTextRuns) {
      push(
        `${pPath}.runs`,
        "limit_exceeded",
        `Text element exceeds maximum of ${studioMaxSlideTextRuns} runs.`,
      );
      return paragraphs;
    }
    const runs: Array<StudioSlideTextRun> = [];
    for (let rIdx = 0; rIdx < rawParagraph.runs.length; rIdx += 1) {
      const rawRun: unknown = rawParagraph.runs[rIdx];
      const rPath = `${pPath}.runs[${rIdx}]`;
      if (!isPlainObject(rawRun)) {
        push(rPath, "invalid_payload", "Run must be an object.");
        continue;
      }
      if (!isXmlSafeString(rawRun.text)) {
        push(`${rPath}.text`, "invalid_payload", "Run text must be an XML-safe string.");
        continue;
      }
      if (lineBreakPattern.test(rawRun.text)) {
        push(
          `${rPath}.text`,
          "invalid_payload",
          "Run text cannot contain line breaks; start a new paragraph instead.",
        );
        continue;
      }
      for (const mark of ["bold", "italic", "underline"] as const) {
        if (rawRun[mark] !== undefined && typeof rawRun[mark] !== "boolean") {
          push(`${rPath}.${mark}`, "invalid_payload", `Run ${mark} must be a boolean.`);
        }
      }
      if (rawRun.color !== undefined && !isValidStudioChartHexColor(rawRun.color)) {
        push(`${rPath}.color`, "invalid_payload", "Run color must be a #RRGGBB hex string.");
      }
      totalChars += rawRun.text.length;
      if (totalChars > studioMaxSlideTextLength) {
        push(
          `${rPath}.text`,
          "limit_exceeded",
          `Text element exceeds ${studioMaxSlideTextLength} characters.`,
        );
        return paragraphs;
      }
      if (rawRun.text.length === 0) {
        continue;
      }
      const run: StudioSlideTextRun = {
        text: rawRun.text,
        ...(rawRun.bold === true ? { bold: true } : {}),
        ...(rawRun.italic === true ? { italic: true } : {}),
        ...(rawRun.underline === true ? { underline: true } : {}),
        ...(isValidStudioChartHexColor(rawRun.color) ? { color: rawRun.color } : {}),
      };
      const last = runs.at(-1);
      if (last !== undefined && sameStudioSlideTextFormat(last, run)) {
        runs[runs.length - 1] = { ...last, text: last.text + run.text };
      } else {
        runs.push(run);
      }
    }
    paragraphs.push({ runs, ...(rawParagraph.bullet === true ? { bullet: true } : {}) });
  }
  return paragraphs;
};

const validateTextElement = (
  rawEl: Record<string, unknown>,
  base: StudioSlideElementBase,
  elPath: string,
  push: ElementValidationContext["push"],
): StudioSlideTextElement => {
  const paragraphs = validateTextParagraphs(rawEl, elPath, push);

  if (rawEl.fontSize !== undefined && !isFiniteInRange(rawEl.fontSize, 8, 160)) {
    push(`${elPath}.fontSize`, "invalid_payload", "fontSize must be between 8 and 160.");
  }
  if (rawEl.fontWeight !== undefined && !isFontWeight(rawEl.fontWeight)) {
    push(`${elPath}.fontWeight`, "invalid_payload", "Invalid fontWeight.");
  }
  if (rawEl.align !== undefined && !isTextAlign(rawEl.align)) {
    push(`${elPath}.align`, "invalid_payload", "Invalid align.");
  }
  if (rawEl.verticalAlign !== undefined && !isVerticalAlign(rawEl.verticalAlign)) {
    push(`${elPath}.verticalAlign`, "invalid_payload", "Invalid verticalAlign.");
  }
  if (rawEl.color !== undefined && !isValidStudioChartHexColor(rawEl.color)) {
    push(`${elPath}.color`, "invalid_payload", "color must be a #RRGGBB hex string.");
  }
  if (rawEl.backgroundColor !== undefined && !isValidStudioChartHexColor(rawEl.backgroundColor)) {
    push(
      `${elPath}.backgroundColor`,
      "invalid_payload",
      "backgroundColor must be a #RRGGBB hex string.",
    );
  }
  if (rawEl.borderColor !== undefined && !isValidStudioChartHexColor(rawEl.borderColor)) {
    push(`${elPath}.borderColor`, "invalid_payload", "borderColor must be a #RRGGBB hex string.");
  }
  if (rawEl.borderRadius !== undefined && !isFiniteInRange(rawEl.borderRadius, 0, 200)) {
    push(`${elPath}.borderRadius`, "invalid_payload", "borderRadius must be in [0, 200].");
  }
  if (rawEl.padding !== undefined && !isFiniteInRange(rawEl.padding, 0, 120)) {
    push(`${elPath}.padding`, "invalid_payload", "padding must be in [0, 120].");
  }
  if (rawEl.lineHeight !== undefined && !isFiniteInRange(rawEl.lineHeight, 0.8, 3)) {
    push(`${elPath}.lineHeight`, "invalid_payload", "lineHeight must be in [0.8, 3].");
  }
  if (rawEl.fontFamily !== undefined && !isFontFamily(rawEl.fontFamily)) {
    push(`${elPath}.fontFamily`, "invalid_payload", "fontFamily must be sans, serif, or mono.");
  }

  return {
    ...base,
    kind: "text",
    paragraphs,
    ...(isFiniteInRange(rawEl.fontSize, 8, 160) ? { fontSize: rawEl.fontSize } : {}),
    ...(isFontWeight(rawEl.fontWeight) ? { fontWeight: rawEl.fontWeight } : {}),
    ...(isTextAlign(rawEl.align) ? { align: rawEl.align } : {}),
    ...(isVerticalAlign(rawEl.verticalAlign) ? { verticalAlign: rawEl.verticalAlign } : {}),
    ...(isValidStudioChartHexColor(rawEl.color) ? { color: rawEl.color } : {}),
    ...(isValidStudioChartHexColor(rawEl.backgroundColor)
      ? { backgroundColor: rawEl.backgroundColor }
      : {}),
    ...(isValidStudioChartHexColor(rawEl.borderColor) ? { borderColor: rawEl.borderColor } : {}),
    ...(isFiniteInRange(rawEl.borderRadius, 0, 200) ? { borderRadius: rawEl.borderRadius } : {}),
    ...(isFiniteInRange(rawEl.padding, 0, 120) ? { padding: rawEl.padding } : {}),
    ...(isFiniteInRange(rawEl.lineHeight, 0.8, 3) ? { lineHeight: rawEl.lineHeight } : {}),
    ...(isFontFamily(rawEl.fontFamily) ? { fontFamily: rawEl.fontFamily } : {}),
  };
};

const validateShapeElement = (
  rawEl: Record<string, unknown>,
  base: StudioSlideElementBase,
  elPath: string,
  push: ElementValidationContext["push"],
): StudioSlideShapeElement => {
  if (!isShapeKind(rawEl.shape)) {
    push(
      `${elPath}.shape`,
      "invalid_payload",
      `shape must be one of: ${studioSlideShapeKinds.join(", ")}.`,
    );
  }
  if (rawEl.fill !== undefined && !isValidStudioChartHexColor(rawEl.fill)) {
    push(`${elPath}.fill`, "invalid_payload", "Shape fill must be a #RRGGBB hex string.");
  }
  if (rawEl.stroke !== undefined && !isValidStudioChartHexColor(rawEl.stroke)) {
    push(`${elPath}.stroke`, "invalid_payload", "Shape stroke must be a #RRGGBB hex string.");
  }
  if (rawEl.strokeWidth !== undefined && !isFiniteInRange(rawEl.strokeWidth, 0, 40)) {
    push(`${elPath}.strokeWidth`, "invalid_payload", "strokeWidth must be in [0, 40].");
  }
  if (rawEl.borderRadius !== undefined && !isFiniteInRange(rawEl.borderRadius, 0, 200)) {
    push(`${elPath}.borderRadius`, "invalid_payload", "borderRadius must be in [0, 200].");
  }
  for (const end of ["arrowStart", "arrowEnd"] as const) {
    if (rawEl[end] !== undefined && typeof rawEl[end] !== "boolean") {
      push(`${elPath}.${end}`, "invalid_payload", `${end} must be a boolean.`);
    }
  }

  let label: StudioSlideShapeLabel | undefined;
  if (rawEl.label !== undefined) {
    if (!isPlainObject(rawEl.label)) {
      push(`${elPath}.label`, "invalid_payload", "Shape label must be an object.");
    } else {
      const lbl = rawEl.label;
      if (!isXmlSafeString(lbl.text) || lbl.text.length > studioMaxSlideCellLength) {
        push(
          `${elPath}.label.text`,
          "invalid_payload",
          `Shape label text must be an XML-safe string (max ${studioMaxSlideCellLength} chars).`,
        );
      }
      if (lbl.color !== undefined && !isValidStudioChartHexColor(lbl.color)) {
        push(`${elPath}.label.color`, "invalid_payload", "label.color must be #RRGGBB.");
      }
      if (lbl.fontSize !== undefined && !isFiniteInRange(lbl.fontSize, 8, 160)) {
        push(`${elPath}.label.fontSize`, "invalid_payload", "label.fontSize must be in [8, 160].");
      }
      if (lbl.fontWeight !== undefined && !isFontWeight(lbl.fontWeight)) {
        push(`${elPath}.label.fontWeight`, "invalid_payload", "Invalid label.fontWeight.");
      }
      if (lbl.align !== undefined && !isTextAlign(lbl.align)) {
        push(`${elPath}.label.align`, "invalid_payload", "Invalid label.align.");
      }
      if (isXmlSafeString(lbl.text)) {
        label = {
          text: lbl.text,
          ...(isValidStudioChartHexColor(lbl.color) ? { color: lbl.color } : {}),
          ...(isFiniteInRange(lbl.fontSize, 8, 160) ? { fontSize: lbl.fontSize } : {}),
          ...(isFontWeight(lbl.fontWeight) ? { fontWeight: lbl.fontWeight } : {}),
          ...(isTextAlign(lbl.align) ? { align: lbl.align } : {}),
        };
      }
    }
  }

  return {
    ...base,
    kind: "shape",
    shape: isShapeKind(rawEl.shape) ? rawEl.shape : "rect",
    ...(isValidStudioChartHexColor(rawEl.fill) ? { fill: rawEl.fill } : {}),
    ...(isValidStudioChartHexColor(rawEl.stroke) ? { stroke: rawEl.stroke } : {}),
    ...(isFiniteInRange(rawEl.strokeWidth, 0, 40) ? { strokeWidth: rawEl.strokeWidth } : {}),
    ...(isFiniteInRange(rawEl.borderRadius, 0, 200) ? { borderRadius: rawEl.borderRadius } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(rawEl.arrowStart === true ? { arrowStart: true } : {}),
    ...(rawEl.arrowEnd === true ? { arrowEnd: true } : {}),
  };
};

/** A crop is four shares of the picture that leave some of it each way, or none. */
const validImageCrop = (value: unknown): StudioSlideImageCrop | undefined => {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { left, top, right, bottom } = value;
  if (
    !isFiniteInRange(left, 0, studioMaxSlideImageCrop) ||
    !isFiniteInRange(top, 0, studioMaxSlideImageCrop) ||
    !isFiniteInRange(right, 0, studioMaxSlideImageCrop) ||
    !isFiniteInRange(bottom, 0, studioMaxSlideImageCrop) ||
    left + right > studioMaxSlideImageCrop ||
    top + bottom > studioMaxSlideImageCrop
  ) {
    return undefined;
  }
  return { left, top, right, bottom };
};

const validateImageElement = (
  rawEl: Record<string, unknown>,
  base: StudioSlideElementBase,
  elPath: string,
  ctx: ElementValidationContext,
): StudioSlideImageElement => {
  const { push, options } = ctx;
  let assetId = "";
  if (!isSafeAssetRefId(rawEl.assetId)) {
    push(
      `${elPath}.assetId`,
      "unauthorized_asset",
      "Image element must reference a safe workspace assetId (never a host path or URL).",
    );
  } else if (options?.assetIds !== undefined && !options.assetIds.has(rawEl.assetId)) {
    push(
      `${elPath}.assetId`,
      "unauthorized_asset",
      `Image element "${base.id}" references undeclared asset "${rawEl.assetId}".`,
    );
  } else {
    assetId = rawEl.assetId;
  }
  if (rawEl.fit !== undefined && !isImageFit(rawEl.fit)) {
    push(`${elPath}.fit`, "invalid_payload", "Image fit must be contain or cover.");
  }
  if (rawEl.borderRadius !== undefined && !isFiniteInRange(rawEl.borderRadius, 0, 200)) {
    push(`${elPath}.borderRadius`, "invalid_payload", "borderRadius must be in [0, 200].");
  }
  const crop = validImageCrop(rawEl.crop);
  if (rawEl.crop !== undefined && crop === undefined) {
    push(
      `${elPath}.crop`,
      "invalid_payload",
      `Image crop must be { left, top, right, bottom } shares of the picture, leaving at least ${Math.round((1 - studioMaxSlideImageCrop) * 100)}% of it each way.`,
    );
  }
  if (rawEl.stroke !== undefined && !isValidStudioChartHexColor(rawEl.stroke)) {
    push(`${elPath}.stroke`, "invalid_payload", "Image stroke must be a #RRGGBB hex string.");
  }
  if (rawEl.strokeWidth !== undefined && !isFiniteInRange(rawEl.strokeWidth, 0, 40)) {
    push(`${elPath}.strokeWidth`, "invalid_payload", "strokeWidth must be in [0, 40].");
  }
  if (
    rawEl.alt !== undefined &&
    (!isXmlSafeString(rawEl.alt) || rawEl.alt.length > studioMaxSlideAltLength)
  ) {
    push(
      `${elPath}.alt`,
      "invalid_payload",
      `Image alt must be an XML-safe string (max ${studioMaxSlideAltLength} chars).`,
    );
  }
  return {
    ...base,
    kind: "image",
    assetId,
    ...(isImageFit(rawEl.fit) ? { fit: rawEl.fit } : {}),
    ...(crop !== undefined ? { crop } : {}),
    ...(isFiniteInRange(rawEl.borderRadius, 0, 200) ? { borderRadius: rawEl.borderRadius } : {}),
    ...(isValidStudioChartHexColor(rawEl.stroke) ? { stroke: rawEl.stroke } : {}),
    ...(isFiniteInRange(rawEl.strokeWidth, 0, 40) ? { strokeWidth: rawEl.strokeWidth } : {}),
    ...(isXmlSafeString(rawEl.alt) ? { alt: rawEl.alt } : {}),
  };
};

const validateTableElement = (
  rawEl: Record<string, unknown>,
  base: StudioSlideElementBase,
  elPath: string,
  push: ElementValidationContext["push"],
): StudioSlideTableElement => {
  const rows: Array<ReadonlyArray<string>> = [];
  let colCount = 0;
  if (!Array.isArray(rawEl.rows) || rawEl.rows.length === 0) {
    push(`${elPath}.rows`, "invalid_payload", "Table must contain at least one row.");
  } else if (rawEl.rows.length > studioMaxTableRows) {
    push(
      `${elPath}.rows`,
      "limit_exceeded",
      `Table exceeds maximum of ${studioMaxTableRows} rows.`,
    );
  } else {
    for (let rIdx = 0; rIdx < rawEl.rows.length; rIdx += 1) {
      const rawRow: unknown = rawEl.rows[rIdx];
      if (!Array.isArray(rawRow) || rawRow.length === 0) {
        push(`${elPath}.rows[${rIdx}]`, "invalid_payload", "Table row must be a non-empty array.");
        continue;
      }
      if (rawRow.length > studioMaxTableCols) {
        push(
          `${elPath}.rows[${rIdx}]`,
          "limit_exceeded",
          `Table row exceeds maximum of ${studioMaxTableCols} columns.`,
        );
        continue;
      }
      if (colCount === 0) {
        colCount = rawRow.length;
      } else if (rawRow.length !== colCount) {
        push(
          `${elPath}.rows[${rIdx}]`,
          "invalid_payload",
          `Table row ${rIdx} has ${rawRow.length} columns; expected ${colCount}.`,
        );
      }
      const cells: Array<string> = [];
      for (let cIdx = 0; cIdx < rawRow.length; cIdx += 1) {
        const cell: unknown = rawRow[cIdx];
        if (!isXmlSafeString(cell)) {
          push(
            `${elPath}.rows[${rIdx}][${cIdx}]`,
            "invalid_payload",
            "Table cell must be an XML-safe string.",
          );
        } else if (cell.length > studioMaxSlideCellLength) {
          push(
            `${elPath}.rows[${rIdx}][${cIdx}]`,
            "limit_exceeded",
            `Table cell exceeds ${studioMaxSlideCellLength} characters.`,
          );
        } else {
          cells.push(cell);
        }
      }
      rows.push(cells);
    }
  }

  if (rawEl.headerRow !== undefined && typeof rawEl.headerRow !== "boolean") {
    push(`${elPath}.headerRow`, "invalid_payload", "headerRow must be a boolean.");
  }
  let columnWidths: Array<number> | undefined;
  if (rawEl.columnWidths !== undefined) {
    if (!Array.isArray(rawEl.columnWidths)) {
      push(`${elPath}.columnWidths`, "invalid_payload", "columnWidths must be an array.");
    } else if (rawEl.columnWidths.length > studioMaxTableCols) {
      push(
        `${elPath}.columnWidths`,
        "limit_exceeded",
        `columnWidths exceeds maximum of ${studioMaxTableCols} columns.`,
      );
    } else if (
      rawEl.columnWidths.length === 0 ||
      (colCount > 0 && rawEl.columnWidths.length !== colCount)
    ) {
      push(
        `${elPath}.columnWidths`,
        "invalid_payload",
        "columnWidths must match table column count.",
      );
    } else {
      columnWidths = [];
      for (let wIdx = 0; wIdx < rawEl.columnWidths.length; wIdx += 1) {
        const w: unknown = rawEl.columnWidths[wIdx];
        if (!isFiniteInRange(w, 0.01, studioSlideWidth * 2)) {
          push(
            `${elPath}.columnWidths[${wIdx}]`,
            "invalid_payload",
            "columnWidths entries must be positive finite numbers.",
          );
        } else {
          columnWidths.push(w);
        }
      }
    }
  }
  if (rawEl.fontSize !== undefined && !isFiniteInRange(rawEl.fontSize, 8, 64)) {
    push(`${elPath}.fontSize`, "invalid_payload", "Table fontSize must be in [8, 64].");
  }
  const tableColorKeys = [
    "headerFill",
    "headerColor",
    "stripeFill",
    "borderColor",
    "cellColor",
  ] as const;
  for (const ck of tableColorKeys) {
    const cv = rawEl[ck];
    if (cv !== undefined && !isValidStudioChartHexColor(cv)) {
      push(`${elPath}.${ck}`, "invalid_payload", `Table ${ck} must be a #RRGGBB hex string.`);
    }
  }
  if (rawEl.borders !== undefined && !isTableBorders(rawEl.borders)) {
    push(`${elPath}.borders`, "invalid_payload", 'Table borders must be "all", "rows" or "none".');
  }
  const cellFills = validateTableCellFills(rawEl.cellFills, rows, `${elPath}.cellFills`, push);
  const columnAligns = validateTableColumnAligns(
    rawEl.columnAligns,
    colCount,
    `${elPath}.columnAligns`,
    push,
  );

  return {
    ...base,
    kind: "table",
    rows,
    ...(typeof rawEl.headerRow === "boolean" ? { headerRow: rawEl.headerRow } : {}),
    ...(columnWidths !== undefined ? { columnWidths } : {}),
    ...(isFiniteInRange(rawEl.fontSize, 8, 64) ? { fontSize: rawEl.fontSize } : {}),
    ...(isValidStudioChartHexColor(rawEl.headerFill) ? { headerFill: rawEl.headerFill } : {}),
    ...(isValidStudioChartHexColor(rawEl.headerColor) ? { headerColor: rawEl.headerColor } : {}),
    ...(isValidStudioChartHexColor(rawEl.stripeFill) ? { stripeFill: rawEl.stripeFill } : {}),
    ...(isValidStudioChartHexColor(rawEl.borderColor) ? { borderColor: rawEl.borderColor } : {}),
    ...(isValidStudioChartHexColor(rawEl.cellColor) ? { cellColor: rawEl.cellColor } : {}),
    ...(isTableBorders(rawEl.borders) ? { borders: rawEl.borders } : {}),
    ...(cellFills !== undefined ? { cellFills } : {}),
    ...(columnAligns !== undefined ? { columnAligns } : {}),
  };
};

/** A table's column alignments: one per column, each left, center or right. */
const validateTableColumnAligns = (
  raw: unknown,
  columnCount: number,
  path: string,
  push: ElementValidationContext["push"],
): ReadonlyArray<StudioSlideTextAlign> | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length !== columnCount) {
    push(path, "invalid_payload", "columnAligns must have one entry for every table column.");
    return undefined;
  }
  const aligns: Array<StudioSlideTextAlign> = [];
  for (let c = 0; c < raw.length; c += 1) {
    const align: unknown = raw[c];
    if (!isTextAlign(align)) {
      push(
        `${path}[${c}]`,
        "invalid_payload",
        'A column alignment must be "left", "center" or "right".',
      );
      return undefined;
    }
    aligns.push(align);
  }
  return aligns;
};

/** A table's cell fills: the same shape as its rows, each a colour or null. */
const validateTableCellFills = (
  raw: unknown,
  rows: ReadonlyArray<ReadonlyArray<string>>,
  path: string,
  push: ElementValidationContext["push"],
): ReadonlyArray<ReadonlyArray<string | null>> | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  const mismatch = () => {
    push(path, "invalid_payload", "cellFills must have one entry for every table cell.");
    return undefined;
  };
  if (!Array.isArray(raw) || raw.length !== rows.length) {
    return mismatch();
  }
  const fills: Array<ReadonlyArray<string | null>> = [];
  for (let r = 0; r < rows.length; r += 1) {
    const rawRow: unknown = raw[r];
    if (!Array.isArray(rawRow) || rawRow.length !== rows[r]!.length) {
      return mismatch();
    }
    const checked: Array<string | null> = [];
    for (let c = 0; c < rawRow.length; c += 1) {
      const fill: unknown = rawRow[c];
      if (fill === null || isValidStudioChartHexColor(fill)) {
        checked.push(fill);
      } else {
        push(
          `${path}[${r}][${c}]`,
          "invalid_payload",
          "A cell fill must be a #RRGGBB hex string or null.",
        );
        return undefined;
      }
    }
    fills.push(checked);
  }
  return fills;
};

const validateChartElement = (
  rawEl: Record<string, unknown>,
  base: StudioSlideElementBase,
  elPath: string,
  ctx: ElementValidationContext,
): StudioSlideChartElement => {
  const { push, seenInlineChartIds, pendingChartRefs } = ctx;
  const hasChartId = rawEl.chartId !== undefined;
  const hasInlineChart = rawEl.chart !== undefined;
  if (!hasChartId && !hasInlineChart) {
    push(elPath, "invalid_payload", "Chart element must provide either chartId or inline chart.");
  }

  let validChartId: string | undefined;
  if (hasChartId) {
    if (!isSafeIdString(rawEl.chartId)) {
      push(`${elPath}.chartId`, "invalid_payload", "Chart element chartId is invalid.");
    } else {
      validChartId = rawEl.chartId;
    }
  }

  let validChart: StudioChartSpec | undefined;
  if (hasInlineChart) {
    const chartChecked = validateStudioChartSpec(rawEl.chart);
    if (!chartChecked.ok) {
      const first = chartChecked.issues[0];
      push(
        `${elPath}.chart`,
        "invalid_payload",
        `Invalid inline chart${first !== undefined ? ` (${first.path}: ${first.message})` : ""}.`,
      );
    } else if (seenInlineChartIds.has(chartChecked.value.id)) {
      push(
        `${elPath}.chart.id`,
        "invalid_payload",
        `Duplicate inline chart id "${chartChecked.value.id}" in slides deck.`,
      );
    } else {
      seenInlineChartIds.add(chartChecked.value.id);
      validChart = chartChecked.value;
    }
  }

  if (validChartId !== undefined && validChart !== undefined && validChart.id !== validChartId) {
    push(
      `${elPath}.chartId`,
      "invalid_payload",
      `Chart element chartId "${validChartId}" does not match inline chart id "${validChart.id}".`,
    );
  }
  if (validChartId !== undefined && validChart === undefined) {
    pendingChartRefs.push({ path: `${elPath}.chartId`, chartId: validChartId });
  }

  return {
    ...base,
    kind: "chart",
    ...(validChartId !== undefined ? { chartId: validChartId } : {}),
    ...(validChart !== undefined ? { chart: validChart } : {}),
  };
};

export const validateSlideElement = (
  rawEl: unknown,
  elPath: string,
  ctx: ElementValidationContext,
): StudioSlideElement | null => {
  if (!isPlainObject(rawEl)) {
    ctx.push(elPath, "invalid_payload", "Slide element must be an object.");
    return null;
  }
  const base = validateElementBase(rawEl, elPath, ctx);
  switch (rawEl.kind) {
    case "text":
      return validateTextElement(rawEl, base, elPath, ctx.push);
    case "shape":
      return validateShapeElement(rawEl, base, elPath, ctx.push);
    case "image":
      return validateImageElement(rawEl, base, elPath, ctx);
    case "table":
      return validateTableElement(rawEl, base, elPath, ctx.push);
    case "chart":
      return validateChartElement(rawEl, base, elPath, ctx);
    default:
      ctx.push(
        `${elPath}.kind`,
        "invalid_payload",
        'Element kind must be one of: "text", "shape", "image", "table", "chart".',
      );
      return null;
  }
};
