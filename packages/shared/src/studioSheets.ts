import {
  isValidStudioChartHexColor,
  studioChartKinds,
  studioChartLegendPositions,
  studioChartMaxCategories,
  studioChartMaxIdLength,
  studioChartMaxLabelLength,
  studioChartMaxSeries,
  studioChartMaxTitleLength,
  studioChartMaxUnitLength,
  studioChartValueFormats,
  type StudioChartKind,
  type StudioChartLegendPosition,
  type StudioChartSeries,
  type StudioChartSpec,
  type StudioChartValueAxis,
  type StudioChartValueFormat,
  validateStudioChartSpec,
} from "./studioCharts.ts";
import { studioChartMaxMagnitude } from "./studioChartSpec.ts";
import type { StudioDocumentEnvelope } from "./studioDocumentContracts.ts";
import {
  colLettersToIndex,
  expandA1Range,
  hasControlChars,
  isPrototypePollutingKey,
  isSafeSheetId,
  isValidNamedRangeName,
  isValidSheetName,
  parseA1Range,
  parseA1Ref,
  studioMaxIronCalcSnapshotBase64Length,
  studioMaxLongFormulaTotalLength,
  studioMaxRenamedFormulaLength,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetCols,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  studioMaxSheetNamedRanges,
  studioMaxSheetNumberFormatLength,
  studioMaxSheetRowHeight,
  studioMaxSheetRows,
  studioMaxSheets,
  studioMinSheetColumnWidth,
  studioMinSheetRowHeight,
  studioSheetCellAligns,
  studioSheetsSchemaVersion,
  type StudioSheetCell,
  type StudioSheetCellAlign,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetChartSeriesBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetsEvaluationSummary,
  type StudioSheetsValidationIssue,
  type StudioSheetsValidationIssueCode,
  type StudioSheetsValidationResult,
  type StudioSheetsWorkbook,
} from "./studioSheetsTypes.ts";

/**
 * Pure, Effect-free Native Sheets workbook validator, chart range resolver,
 * and envelope extractor.
 */

const base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/;
const isStudioChartKind = (value: unknown): value is StudioChartKind =>
  typeof value === "string" && (studioChartKinds as ReadonlyArray<string>).includes(value);
const isStudioChartLegendPosition = (value: unknown): value is StudioChartLegendPosition =>
  typeof value === "string" &&
  (studioChartLegendPositions as ReadonlyArray<string>).includes(value);
const isStudioChartValueFormat = (value: unknown): value is StudioChartValueFormat =>
  typeof value === "string" && (studioChartValueFormats as ReadonlyArray<string>).includes(value);
const isStudioSheetCellAlign = (value: unknown): value is StudioSheetCellAlign =>
  typeof value === "string" && (studioSheetCellAligns as ReadonlyArray<string>).includes(value);

const workbookAllowedKeys: ReadonlySet<string> = new Set([
  "schemaVersion",
  "sheets",
  "namedRanges",
  "charts",
  "ironCalcSnapshotBase64",
  "evaluationSummary",
]);

const sheetAllowedKeys: ReadonlySet<string> = new Set([
  "sheetId",
  "name",
  "index",
  "frozenRows",
  "frozenCols",
  "columnWidths",
  "rowHeights",
  "cells",
]);

const cellAllowedKeys: ReadonlySet<string> = new Set([
  "input",
  "value",
  "formatted",
  "error",
  "numberFormat",
  "style",
]);

const cellStyleAllowedKeys: ReadonlySet<string> = new Set([
  "bold",
  "italic",
  "align",
  "bgColor",
  "textColor",
]);

const namedRangeAllowedKeys: ReadonlySet<string> = new Set(["name", "formula", "scopeSheetId"]);

const chartBindingAllowedKeys: ReadonlySet<string> = new Set([
  "id",
  "sheetId",
  "kind",
  "title",
  "subtitle",
  "categoriesRange",
  "seriesRanges",
  "xValuesRange",
  "valueAxis",
  "legendPosition",
  "showDataLabels",
  "showGridlines",
  "stacked",
  "palette",
  "spec",
]);

const chartSeriesBindingAllowedKeys: ReadonlySet<string> = new Set([
  "id",
  "name",
  "range",
  "color",
]);

const valueAxisAllowedKeys: ReadonlySet<string> = new Set(["min", "max", "step", "unit", "format"]);

const evalSummaryAllowedKeys: ReadonlySet<string> = new Set([
  "evaluatedAt",
  "formulaErrorCount",
  "cellCount",
  "sheetCount",
]);

export const isPlainSheetRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const checkObjectKeys = (
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string> | null,
  path: string,
  push: (path: string, code: StudioSheetsValidationIssueCode, message: string) => void,
): boolean => {
  if (Object.prototype.hasOwnProperty.call(obj, "__proto__")) {
    push(path, "invalid_payload", `Prototype-polluting key "__proto__" is not allowed.`);
    return false;
  }
  let ok = true;
  for (const key of Object.keys(obj)) {
    const keyPath = path.length > 0 ? `${path}.${key}` : key;
    if (isPrototypePollutingKey(key)) {
      push(keyPath, "invalid_payload", `Prototype-polluting key "${key}" is not allowed.`);
      ok = false;
    } else if (allowed !== null && !allowed.has(key)) {
      push(keyPath, "invalid_payload", `Unexpected field "${key}".`);
      ok = false;
    }
  }
  return ok;
};

export const validateCellStyle = (
  raw: unknown,
  path: string,
  push: (path: string, code: StudioSheetsValidationIssueCode, message: string) => void,
): StudioSheetCellStyle | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainSheetRecord(raw)) {
    push(path, "invalid_payload", "Cell style must be an object.");
    return undefined;
  }
  if (!checkObjectKeys(raw, cellStyleAllowedKeys, path, push)) {
    return undefined;
  }
  let bold: boolean | undefined;
  let italic: boolean | undefined;
  let align: StudioSheetCellAlign | undefined;
  let bgColor: string | undefined;
  let textColor: string | undefined;

  if (raw.bold !== undefined) {
    if (typeof raw.bold !== "boolean") {
      push(`${path}.bold`, "invalid_payload", "Cell style bold must be a boolean.");
    } else {
      bold = raw.bold;
    }
  }
  if (raw.italic !== undefined) {
    if (typeof raw.italic !== "boolean") {
      push(`${path}.italic`, "invalid_payload", "Cell style italic must be a boolean.");
    } else {
      italic = raw.italic;
    }
  }
  if (raw.align !== undefined) {
    if (!isStudioSheetCellAlign(raw.align)) {
      push(`${path}.align`, "invalid_payload", "Cell style align must be left, center, or right.");
    } else {
      align = raw.align;
    }
  }
  if (raw.bgColor !== undefined) {
    if (!isValidStudioChartHexColor(raw.bgColor)) {
      push(`${path}.bgColor`, "invalid_payload", "Cell style bgColor must be a #RRGGBB hex color.");
    } else {
      bgColor = raw.bgColor;
    }
  }
  if (raw.textColor !== undefined) {
    if (!isValidStudioChartHexColor(raw.textColor)) {
      push(
        `${path}.textColor`,
        "invalid_payload",
        "Cell style textColor must be a #RRGGBB hex color.",
      );
    } else {
      textColor = raw.textColor;
    }
  }
  return {
    ...(bold !== undefined ? { bold } : {}),
    ...(italic !== undefined ? { italic } : {}),
    ...(align !== undefined ? { align } : {}),
    ...(bgColor !== undefined ? { bgColor } : {}),
    ...(textColor !== undefined ? { textColor } : {}),
  };
};

/**
 * How a caller lets one cell input or named range formula past
 * {@link studioMaxSheetFormulaLength}: `longFormulaAllowed` is asked only
 * about valid text longer than the limit.
 */
/** Where a formula's text sits: a cell's input is a formula only when it reads as one. */
export type StudioSheetsFormulaPlace = "cellInput" | "namedRange";

export interface LongFormulaOptions {
  readonly longFormulaAllowed?: (text: string) => boolean;
}

export const validateSheetCell = (
  raw: unknown,
  path: string,
  push: (path: string, code: StudioSheetsValidationIssueCode, message: string) => void,
  options?: LongFormulaOptions,
): StudioSheetCell | null => {
  if (!isPlainSheetRecord(raw)) {
    push(path, "invalid_payload", "Cell entry must be an object.");
    return null;
  }
  if (!checkObjectKeys(raw, cellAllowedKeys, path, push)) {
    return null;
  }
  if (typeof raw.input !== "string" || !raw.input.isWellFormed() || hasControlChars(raw.input)) {
    push(`${path}.input`, "invalid_payload", "Cell input must be a valid string.");
    return null;
  }
  if (
    raw.input.length > studioMaxSheetFormulaLength &&
    options?.longFormulaAllowed?.(raw.input) !== true
  ) {
    push(
      `${path}.input`,
      "limit_exceeded",
      `Cell input exceeds maximum length of ${studioMaxSheetFormulaLength} characters.`,
    );
    return null;
  }

  let value: StudioSheetCell["value"];
  if (raw.value !== undefined) {
    if (
      raw.value === null ||
      typeof raw.value === "boolean" ||
      (typeof raw.value === "number" && Number.isFinite(raw.value)) ||
      (typeof raw.value === "string" && raw.value.isWellFormed() && !hasControlChars(raw.value))
    ) {
      if (typeof raw.value === "string" && raw.value.length > studioMaxSheetFormulaLength) {
        push(`${path}.value`, "limit_exceeded", "Cached cell value exceeds maximum length.");
      } else {
        value = raw.value;
      }
    } else {
      push(`${path}.value`, "invalid_payload", "Cached cell value must be a finite scalar.");
    }
  }

  let formatted: string | undefined;
  if (raw.formatted !== undefined) {
    if (
      typeof raw.formatted !== "string" ||
      !raw.formatted.isWellFormed() ||
      hasControlChars(raw.formatted)
    ) {
      push(`${path}.formatted`, "invalid_payload", "Formatted cell display must be a string.");
    } else if (raw.formatted.length > studioMaxSheetFormulaLength) {
      push(`${path}.formatted`, "limit_exceeded", "Formatted cell display exceeds maximum length.");
    } else {
      formatted = raw.formatted;
    }
  }

  let error: string | null | undefined;
  if (raw.error !== undefined) {
    if (raw.error === null) {
      error = null;
    } else if (
      typeof raw.error === "string" &&
      raw.error.isWellFormed() &&
      raw.error.length <= 64 &&
      !hasControlChars(raw.error)
    ) {
      error = raw.error;
    } else {
      push(`${path}.error`, "invalid_payload", "Cell error must be a short string or null.");
    }
  }

  let numberFormat: string | undefined;
  if (raw.numberFormat !== undefined) {
    if (
      typeof raw.numberFormat !== "string" ||
      !raw.numberFormat.isWellFormed() ||
      hasControlChars(raw.numberFormat) ||
      raw.numberFormat.length === 0
    ) {
      push(`${path}.numberFormat`, "invalid_payload", "Cell numberFormat must be a valid string.");
    } else if (raw.numberFormat.length > studioMaxSheetNumberFormatLength) {
      push(
        `${path}.numberFormat`,
        "limit_exceeded",
        `Cell numberFormat exceeds ${studioMaxSheetNumberFormatLength} characters.`,
      );
    } else {
      numberFormat = raw.numberFormat;
    }
  }

  const style = validateCellStyle(raw.style, `${path}.style`, push);

  return {
    input: raw.input,
    ...(value !== undefined ? { value } : {}),
    ...(formatted !== undefined ? { formatted } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(numberFormat !== undefined ? { numberFormat } : {}),
    ...(style !== undefined && Object.keys(style).length > 0 ? { style } : {}),
  };
};

export const normalizeColumnWidthKey = (rawKey: string | number): string | null => {
  if (typeof rawKey === "number") {
    return Number.isInteger(rawKey) && rawKey >= 1 && rawKey <= studioMaxSheetCols
      ? String(rawKey)
      : null;
  }
  if (isPrototypePollutingKey(rawKey)) {
    return null;
  }
  if (/^[1-9][0-9]{0,3}$/.test(rawKey)) {
    const col = Number.parseInt(rawKey, 10);
    return col >= 1 && col <= studioMaxSheetCols ? String(col) : null;
  }
  const col = colLettersToIndex(rawKey);
  return col !== null ? String(col) : null;
};

type IssuePush = (path: string, code: StudioSheetsValidationIssueCode, message: string) => void;

/** A sheet's `frozenRows` or `frozenCols`, or `null` (with an issue pushed) when out of bounds. */
export const validateFrozen = (
  raw: unknown,
  field: "frozenRows" | "frozenCols",
  path: string,
  push: IssuePush,
): number | null => {
  const max = field === "frozenRows" ? studioMaxSheetFrozenRows : studioMaxSheetFrozenCols;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    push(path, "invalid_payload", `${field} must be a non-negative integer.`);
    return null;
  }
  if (raw > max) {
    push(path, "limit_exceeded", `${field} exceeds maximum of ${max}.`);
    return null;
  }
  return raw;
};

/**
 * One `columnWidths` entry: its column as a number (`normalizeColumnWidthKey`)
 * and its width rounded to hundredths, or `null` (with an issue pushed).
 */
export const validateColumnWidthEntry = (
  rawKey: string,
  raw: unknown,
  path: string,
  push: IssuePush,
): { readonly column: string; readonly width: number } | null => {
  const column = normalizeColumnWidthKey(rawKey);
  if (column === null) {
    push(path, "invalid_payload", `Invalid column key "${rawKey}".`);
    return null;
  }
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < studioMinSheetColumnWidth ||
    raw > studioMaxSheetColumnWidth
  ) {
    push(
      path,
      "invalid_payload",
      `Column width must be between ${studioMinSheetColumnWidth} and ${studioMaxSheetColumnWidth}.`,
    );
    return null;
  }
  return { column, width: Math.round(raw * 100) / 100 };
};

/** One `rowHeights` entry: its row and its height rounded to hundredths, or `null` (with an issue pushed). */
export const validateRowHeightEntry = (
  rawKey: string,
  raw: unknown,
  path: string,
  push: IssuePush,
): { readonly row: string; readonly height: number } | null => {
  const rowNum = /^[1-9][0-9]{0,5}$/.test(rawKey) ? Number.parseInt(rawKey, 10) : null;
  if (rowNum === null || rowNum < 1 || rowNum > studioMaxSheetRows) {
    push(path, "invalid_payload", `Invalid row key "${rawKey}".`);
    return null;
  }
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < studioMinSheetRowHeight ||
    raw > studioMaxSheetRowHeight
  ) {
    push(
      path,
      "invalid_payload",
      `Row height must be between ${studioMinSheetRowHeight} and ${studioMaxSheetRowHeight}.`,
    );
    return null;
  }
  return { row: String(rowNum), height: Math.round(raw * 100) / 100 };
};

/**
 * One named range, its scope among `sheetIds`, or `null` (with an issue
 * pushed). Duplicates across ranges are the caller's to find.
 */
export const validateNamedRange = (
  raw: unknown,
  path: string,
  sheetIds: ReadonlySet<string>,
  push: IssuePush,
  options?: LongFormulaOptions,
): StudioSheetNamedRange | null => {
  if (!isPlainSheetRecord(raw)) {
    push(path, "invalid_payload", "Named range must be an object.");
    return null;
  }
  if (!checkObjectKeys(raw, namedRangeAllowedKeys, path, push)) {
    return null;
  }
  if (!isValidNamedRangeName(raw.name)) {
    push(`${path}.name`, "invalid_payload", `Invalid named range name "${String(raw.name)}".`);
    return null;
  }
  if (
    typeof raw.formula !== "string" ||
    !raw.formula.isWellFormed() ||
    hasControlChars(raw.formula) ||
    raw.formula.trim().length === 0 ||
    (raw.formula.length > studioMaxSheetFormulaLength &&
      options?.longFormulaAllowed?.(raw.formula) !== true)
  ) {
    push(`${path}.formula`, "invalid_payload", "Named range formula is invalid.");
    return null;
  }
  if (raw.scopeSheetId !== undefined) {
    if (!isSafeSheetId(raw.scopeSheetId) || !sheetIds.has(raw.scopeSheetId)) {
      push(
        `${path}.scopeSheetId`,
        "invalid_payload",
        `Named range references unknown sheetId "${typeof raw.scopeSheetId === "string" ? raw.scopeSheetId : typeof raw.scopeSheetId}".`,
      );
      return null;
    }
  }
  return {
    name: raw.name,
    formula: raw.formula,
    ...(raw.scopeSheetId !== undefined ? { scopeSheetId: raw.scopeSheetId } : {}),
  };
};

export const validateChartBinding = (
  raw: unknown,
  path: string,
  validSheetIds: ReadonlySet<string>,
  push: (path: string, code: StudioSheetsValidationIssueCode, message: string) => void,
): StudioSheetChartBinding | null => {
  if (!isPlainSheetRecord(raw)) {
    push(path, "invalid_payload", "Chart binding must be an object.");
    return null;
  }
  if (!checkObjectKeys(raw, chartBindingAllowedKeys, path, push)) {
    return null;
  }
  if (!isSafeSheetId(raw.id) || raw.id.length > studioChartMaxIdLength) {
    push(`${path}.id`, "invalid_payload", "Chart binding id must be a valid safe identifier.");
    return null;
  }
  if (!isSafeSheetId(raw.sheetId) || !validSheetIds.has(raw.sheetId)) {
    push(
      `${path}.sheetId`,
      "invalid_payload",
      `Chart "${raw.id}" references unknown sheetId "${String(raw.sheetId)}".`,
    );
    return null;
  }
  if (!isStudioChartKind(raw.kind)) {
    push(`${path}.kind`, "invalid_payload", "Chart binding kind is invalid.");
    return null;
  }
  const chartKind = raw.kind;

  let title: string | undefined;
  if (raw.title !== undefined) {
    if (
      typeof raw.title !== "string" ||
      !raw.title.isWellFormed() ||
      hasControlChars(raw.title) ||
      raw.title.length > studioChartMaxTitleLength
    ) {
      push(`${path}.title`, "invalid_payload", "Chart title is invalid.");
    } else {
      title = raw.title;
    }
  }
  let subtitle: string | undefined;
  if (raw.subtitle !== undefined) {
    if (
      typeof raw.subtitle !== "string" ||
      !raw.subtitle.isWellFormed() ||
      hasControlChars(raw.subtitle) ||
      raw.subtitle.length > studioChartMaxTitleLength
    ) {
      push(`${path}.subtitle`, "invalid_payload", "Chart subtitle is invalid.");
    } else {
      subtitle = raw.subtitle;
    }
  }

  const parsedCategories =
    typeof raw.categoriesRange === "string" ? parseA1Range(raw.categoriesRange) : null;
  if (parsedCategories === null) {
    push(
      `${path}.categoriesRange`,
      "invalid_payload",
      "Chart categoriesRange must be a valid A1 range.",
    );
    return null;
  }
  const catCount =
    (parsedCategories.endRow - parsedCategories.startRow + 1) *
    (parsedCategories.endCol - parsedCategories.startCol + 1);
  if (catCount > studioChartMaxCategories) {
    push(
      `${path}.categoriesRange`,
      "limit_exceeded",
      `Chart categoriesRange exceeds maximum of ${studioChartMaxCategories} categories.`,
    );
    return null;
  }

  let xValuesRange: string | undefined;
  if (raw.xValuesRange !== undefined) {
    const parsedX = typeof raw.xValuesRange === "string" ? parseA1Range(raw.xValuesRange) : null;
    if (parsedX === null) {
      push(
        `${path}.xValuesRange`,
        "invalid_payload",
        "Chart xValuesRange must be a valid A1 range.",
      );
    } else {
      const xCount =
        (parsedX.endRow - parsedX.startRow + 1) * (parsedX.endCol - parsedX.startCol + 1);
      if (xCount > studioChartMaxCategories) {
        push(
          `${path}.xValuesRange`,
          "limit_exceeded",
          `Chart xValuesRange exceeds maximum of ${studioChartMaxCategories} points.`,
        );
      } else {
        xValuesRange = parsedX.canonical;
      }
    }
  }

  const validatedSeries: Array<StudioSheetChartSeriesBinding> = [];
  const seenSeriesIds = new Set<string>();
  if (!Array.isArray(raw.seriesRanges) || raw.seriesRanges.length === 0) {
    push(
      `${path}.seriesRanges`,
      "invalid_payload",
      "Chart must declare at least one series range.",
    );
    return null;
  }
  if (raw.seriesRanges.length > studioChartMaxSeries) {
    push(
      `${path}.seriesRanges`,
      "limit_exceeded",
      `Chart exceeds maximum of ${studioChartMaxSeries} series.`,
    );
    return null;
  }
  if ((chartKind === "pie" || chartKind === "doughnut") && raw.seriesRanges.length > 1) {
    push(
      `${path}.seriesRanges`,
      "invalid_payload",
      `Chart kind "${chartKind}" supports only one series range.`,
    );
    return null;
  }
  for (let i = 0; i < raw.seriesRanges.length; i += 1) {
    const sRaw: unknown = raw.seriesRanges[i];
    const sPath = `${path}.seriesRanges[${i}]`;
    if (!isPlainSheetRecord(sRaw)) {
      push(sPath, "invalid_payload", "Chart series binding must be an object.");
      continue;
    }
    if (!checkObjectKeys(sRaw, chartSeriesBindingAllowedKeys, sPath, push)) {
      continue;
    }
    if (!isSafeSheetId(sRaw.id) || sRaw.id.length > studioChartMaxIdLength) {
      push(`${sPath}.id`, "invalid_payload", "Chart series id is invalid.");
      continue;
    }
    if (seenSeriesIds.has(sRaw.id)) {
      push(`${sPath}.id`, "invalid_payload", `Duplicate chart series id "${sRaw.id}".`);
      continue;
    }
    seenSeriesIds.add(sRaw.id);
    if (
      typeof sRaw.name !== "string" ||
      !sRaw.name.isWellFormed() ||
      hasControlChars(sRaw.name) ||
      sRaw.name.trim().length === 0 ||
      sRaw.name.length > studioChartMaxLabelLength
    ) {
      push(`${sPath}.name`, "invalid_payload", "Chart series name is invalid.");
      continue;
    }
    const parsedRange = typeof sRaw.range === "string" ? parseA1Range(sRaw.range) : null;
    if (parsedRange === null) {
      push(`${sPath}.range`, "invalid_payload", "Chart series range must be a valid A1 range.");
      continue;
    }
    const rCount =
      (parsedRange.endRow - parsedRange.startRow + 1) *
      (parsedRange.endCol - parsedRange.startCol + 1);
    if (rCount > studioChartMaxCategories) {
      push(
        `${sPath}.range`,
        "limit_exceeded",
        `Chart series range exceeds maximum of ${studioChartMaxCategories} points.`,
      );
      continue;
    }
    let color: string | undefined;
    if (sRaw.color !== undefined) {
      if (!isValidStudioChartHexColor(sRaw.color)) {
        push(
          `${sPath}.color`,
          "invalid_payload",
          "Chart series color must be a #RRGGBB hex color.",
        );
        continue;
      }
      color = sRaw.color;
    }
    validatedSeries.push({
      id: sRaw.id,
      name: sRaw.name,
      range: parsedRange.canonical,
      ...(color !== undefined ? { color } : {}),
    });
  }

  let valueAxis: StudioChartValueAxis | undefined;
  if (raw.valueAxis !== undefined) {
    if (!isPlainSheetRecord(raw.valueAxis)) {
      push(`${path}.valueAxis`, "invalid_payload", "Chart valueAxis must be an object.");
    } else if (checkObjectKeys(raw.valueAxis, valueAxisAllowedKeys, `${path}.valueAxis`, push)) {
      const va = raw.valueAxis;
      const nextAxis: {
        min?: number;
        max?: number;
        step?: number;
        unit?: string;
        format?: StudioChartValueFormat;
      } = {};
      if (va.min !== undefined) {
        if (
          typeof va.min !== "number" ||
          !Number.isFinite(va.min) ||
          Math.abs(va.min) > studioChartMaxMagnitude
        ) {
          push(
            `${path}.valueAxis.min`,
            "invalid_payload",
            "valueAxis.min must be a bounded finite number.",
          );
        } else {
          nextAxis.min = va.min;
        }
      }
      if (va.max !== undefined) {
        if (
          typeof va.max !== "number" ||
          !Number.isFinite(va.max) ||
          Math.abs(va.max) > studioChartMaxMagnitude
        ) {
          push(
            `${path}.valueAxis.max`,
            "invalid_payload",
            "valueAxis.max must be a bounded finite number.",
          );
        } else {
          nextAxis.max = va.max;
        }
      }
      if (
        nextAxis.min !== undefined &&
        nextAxis.max !== undefined &&
        nextAxis.max <= nextAxis.min
      ) {
        push(
          `${path}.valueAxis`,
          "invalid_payload",
          "valueAxis.max must be greater than valueAxis.min.",
        );
      }
      if (va.step !== undefined) {
        if (
          typeof va.step !== "number" ||
          !Number.isFinite(va.step) ||
          va.step < 1e-9 ||
          va.step > studioChartMaxMagnitude
        ) {
          push(
            `${path}.valueAxis.step`,
            "invalid_payload",
            "valueAxis.step must be a bounded positive number.",
          );
        } else {
          nextAxis.step = va.step;
        }
      }
      if (va.unit !== undefined) {
        if (
          typeof va.unit !== "string" ||
          !va.unit.isWellFormed() ||
          hasControlChars(va.unit) ||
          va.unit.length > studioChartMaxUnitLength
        ) {
          push(`${path}.valueAxis.unit`, "invalid_payload", "valueAxis.unit is invalid.");
        } else {
          nextAxis.unit = va.unit;
        }
      }
      if (va.format !== undefined) {
        if (!isStudioChartValueFormat(va.format)) {
          push(`${path}.valueAxis.format`, "invalid_payload", "valueAxis.format is invalid.");
        } else {
          nextAxis.format = va.format;
        }
      }
      valueAxis = nextAxis;
    }
  }

  let legendPosition: StudioChartLegendPosition | undefined;
  if (raw.legendPosition !== undefined) {
    if (!isStudioChartLegendPosition(raw.legendPosition)) {
      push(`${path}.legendPosition`, "invalid_payload", "Chart legendPosition is invalid.");
    } else {
      legendPosition = raw.legendPosition;
    }
  }

  let showDataLabels: boolean | undefined;
  if (raw.showDataLabels !== undefined) {
    if (typeof raw.showDataLabels !== "boolean") {
      push(`${path}.showDataLabels`, "invalid_payload", "Chart showDataLabels must be boolean.");
    } else {
      showDataLabels = raw.showDataLabels;
    }
  }
  let showGridlines: boolean | undefined;
  if (raw.showGridlines !== undefined) {
    if (typeof raw.showGridlines !== "boolean") {
      push(`${path}.showGridlines`, "invalid_payload", "Chart showGridlines must be boolean.");
    } else {
      showGridlines = raw.showGridlines;
    }
  }
  let stacked: boolean | undefined;
  if (raw.stacked !== undefined) {
    if (typeof raw.stacked !== "boolean") {
      push(`${path}.stacked`, "invalid_payload", "Chart stacked must be boolean.");
    } else {
      stacked = raw.stacked;
    }
  }

  let palette: ReadonlyArray<string> | undefined;
  if (raw.palette !== undefined) {
    if (
      !Array.isArray(raw.palette) ||
      raw.palette.length === 0 ||
      raw.palette.length > studioChartMaxSeries ||
      !raw.palette.every((c) => isValidStudioChartHexColor(c))
    ) {
      push(`${path}.palette`, "invalid_payload", "Chart palette must be #RRGGBB hex strings.");
    } else {
      palette = raw.palette;
    }
  }

  let spec: StudioChartSpec | undefined;
  if (raw.spec !== undefined) {
    const checkedSpec = validateStudioChartSpec(raw.spec);
    if (!checkedSpec.ok) {
      push(`${path}.spec`, "invalid_payload", "Chart cached spec is invalid.");
    } else if (checkedSpec.value.id !== raw.id) {
      push(`${path}.spec.id`, "invalid_payload", "Chart spec id must match binding id.");
    } else {
      spec = checkedSpec.value;
    }
  }

  return {
    id: raw.id,
    sheetId: raw.sheetId,
    kind: chartKind,
    ...(title !== undefined ? { title } : {}),
    ...(subtitle !== undefined ? { subtitle } : {}),
    categoriesRange: parsedCategories.canonical,
    seriesRanges: validatedSeries,
    ...(xValuesRange !== undefined ? { xValuesRange } : {}),
    ...(valueAxis !== undefined ? { valueAxis } : {}),
    ...(legendPosition !== undefined ? { legendPosition } : {}),
    ...(showDataLabels !== undefined ? { showDataLabels } : {}),
    ...(showGridlines !== undefined ? { showGridlines } : {}),
    ...(stacked !== undefined ? { stacked } : {}),
    ...(palette !== undefined ? { palette } : {}),
    ...(spec !== undefined ? { spec } : {}),
  };
};

/**
 * Strictly validates an untrusted Native Sheets workbook IR with bounded limits,
 * prototype-pollution guards, unique stable `sheetId`s and case-insensitive
 * Excel-valid sheet names, bounded A1 cell coordinates, valid `#RRGGBB` styles,
 * and chart `sheetId` integrity.
 *
 * `longFormulaAllowed` lets a cell input or named range formula past
 * {@link studioMaxSheetFormulaLength} through, given the workbook's valid
 * sheet names. It is asked only within every count limit, never about
 * text past {@link studioMaxRenamedFormulaLength}, and about at most
 * {@link studioMaxLongFormulaTotalLength} characters in all, so a hostile
 * workbook cannot make it slow.
 */
export const validateStudioSheetsWorkbook = (
  input: unknown,
  options?: {
    readonly longFormulaAllowed?: (
      text: string,
      sheetNames: ReadonlyArray<string>,
      place: StudioSheetsFormulaPlace,
    ) => boolean;
  },
): StudioSheetsValidationResult => {
  const issues: Array<StudioSheetsValidationIssue> = [];
  const push = (path: string, code: StudioSheetsValidationIssueCode, message: string) => {
    issues.push({ path, code, message });
  };

  if (!isPlainSheetRecord(input)) {
    return {
      ok: false,
      issues: [
        { path: "", code: "invalid_payload", message: "Sheets workbook must be an object." },
      ],
    };
  }
  checkObjectKeys(input, workbookAllowedKeys, "", push);

  if (input.schemaVersion !== studioSheetsSchemaVersion) {
    push(
      "schemaVersion",
      "invalid_payload",
      `Sheets workbook schemaVersion must be ${studioSheetsSchemaVersion}.`,
    );
  }

  const rawSheets = input.sheets;
  const validatedSheets: Array<StudioSheetDefinition> = [];
  const seenSheetIds = new Set<string>();
  const seenSheetNamesLower = new Set<string>();
  let totalCellCount = 0;
  let totalRowHeightCount = 0;
  // Set once the sheet count is within its limit.
  let cellOptions: LongFormulaOptions | undefined;
  let namedRangeOptions: LongFormulaOptions | undefined;

  if (!Array.isArray(rawSheets)) {
    push("sheets", "invalid_payload", "Sheets workbook must contain a sheets array.");
  } else if (rawSheets.length === 0) {
    push("sheets", "invalid_payload", "Sheets workbook must contain at least one sheet.");
  } else if (rawSheets.length > studioMaxSheets) {
    push("sheets", "limit_exceeded", `Workbook exceeds maximum of ${studioMaxSheets} sheets.`);
  } else {
    if (options?.longFormulaAllowed !== undefined) {
      const allowed = options.longFormulaAllowed;
      const sheetNames = rawSheets.flatMap((sheet: unknown) =>
        isPlainSheetRecord(sheet) && isValidSheetName(sheet.name) ? [sheet.name] : [],
      );
      let budget = studioMaxLongFormulaTotalLength;
      const allowedIn =
        (place: StudioSheetsFormulaPlace) =>
        (text: string): boolean => {
          if (text.length > studioMaxRenamedFormulaLength || text.length > budget) return false;
          budget -= text.length;
          return allowed(text, sheetNames, place);
        };
      cellOptions = { longFormulaAllowed: allowedIn("cellInput") };
      namedRangeOptions = { longFormulaAllowed: allowedIn("namedRange") };
    }
    for (let sIdx = 0; sIdx < rawSheets.length; sIdx += 1) {
      const rawSheet: unknown = rawSheets[sIdx];
      const sPath = `sheets[${sIdx}]`;
      if (!isPlainSheetRecord(rawSheet)) {
        push(sPath, "invalid_payload", "Sheet entry must be an object.");
        continue;
      }
      checkObjectKeys(rawSheet, sheetAllowedKeys, sPath, push);

      let sheetId = "";
      if (!isSafeSheetId(rawSheet.sheetId)) {
        push(`${sPath}.sheetId`, "invalid_payload", "Sheet sheetId must be a valid identifier.");
      } else if (seenSheetIds.has(rawSheet.sheetId)) {
        push(`${sPath}.sheetId`, "invalid_payload", `Duplicate sheetId "${rawSheet.sheetId}".`);
      } else {
        sheetId = rawSheet.sheetId;
        seenSheetIds.add(sheetId);
      }

      let name = "";
      if (!isValidSheetName(rawSheet.name)) {
        push(
          `${sPath}.name`,
          "invalid_payload",
          `Sheet name "${String(rawSheet.name)}" is invalid (1-31 chars, no : \\ / ? * [ ]).`,
        );
      } else {
        const lower = rawSheet.name.toLowerCase();
        if (seenSheetNamesLower.has(lower)) {
          push(
            `${sPath}.name`,
            "invalid_payload",
            `Duplicate sheet name "${rawSheet.name}" (case-insensitive).`,
          );
        } else {
          name = rawSheet.name;
          seenSheetNamesLower.add(lower);
        }
      }

      if (
        rawSheet.index !== undefined &&
        (typeof rawSheet.index !== "number" ||
          !Number.isInteger(rawSheet.index) ||
          rawSheet.index < 0)
      ) {
        push(`${sPath}.index`, "invalid_payload", "Sheet index must be a non-negative integer.");
      }

      const frozenRows =
        rawSheet.frozenRows === undefined
          ? null
          : validateFrozen(rawSheet.frozenRows, "frozenRows", `${sPath}.frozenRows`, push);
      const frozenCols =
        rawSheet.frozenCols === undefined
          ? null
          : validateFrozen(rawSheet.frozenCols, "frozenCols", `${sPath}.frozenCols`, push);

      let columnWidths: Record<string, number> | undefined;
      if (rawSheet.columnWidths !== undefined) {
        if (!isPlainSheetRecord(rawSheet.columnWidths)) {
          push(`${sPath}.columnWidths`, "invalid_payload", "columnWidths must be an object.");
        } else if (checkObjectKeys(rawSheet.columnWidths, null, `${sPath}.columnWidths`, push)) {
          const nextWidths: Record<string, number> = {};
          const keys = Object.keys(rawSheet.columnWidths);
          if (keys.length > studioMaxSheetCols) {
            push(
              `${sPath}.columnWidths`,
              "limit_exceeded",
              `columnWidths exceeds maximum of ${studioMaxSheetCols} entries.`,
            );
          } else {
            for (const rawKey of keys) {
              const entry = validateColumnWidthEntry(
                rawKey,
                rawSheet.columnWidths[rawKey],
                `${sPath}.columnWidths.${rawKey}`,
                push,
              );
              if (entry !== null) {
                nextWidths[entry.column] = entry.width;
              }
            }
            if (Object.keys(nextWidths).length > 0) {
              columnWidths = nextWidths;
            }
          }
        }
      }

      let rowHeights: Record<string, number> | undefined;
      if (rawSheet.rowHeights !== undefined) {
        if (!isPlainSheetRecord(rawSheet.rowHeights)) {
          push(`${sPath}.rowHeights`, "invalid_payload", "rowHeights must be an object.");
        } else if (checkObjectKeys(rawSheet.rowHeights, null, `${sPath}.rowHeights`, push)) {
          const nextHeights: Record<string, number> = {};
          const keys = Object.keys(rawSheet.rowHeights);
          totalRowHeightCount += keys.length;
          if (keys.length > studioMaxSheetRows || totalRowHeightCount > studioMaxSheetCells) {
            push(
              `${sPath}.rowHeights`,
              "limit_exceeded",
              `rowHeights exceeds workbook limit of ${studioMaxSheetCells} entries.`,
            );
          } else {
            for (const rawKey of keys) {
              const entry = validateRowHeightEntry(
                rawKey,
                rawSheet.rowHeights[rawKey],
                `${sPath}.rowHeights.${rawKey}`,
                push,
              );
              if (entry !== null) {
                nextHeights[entry.row] = entry.height;
              }
            }
            if (Object.keys(nextHeights).length > 0) {
              rowHeights = nextHeights;
            }
          }
        }
      }

      const cells: Record<string, StudioSheetCell> = {};
      if (!isPlainSheetRecord(rawSheet.cells)) {
        push(`${sPath}.cells`, "invalid_payload", "Sheet cells must be an object.");
      } else if (checkObjectKeys(rawSheet.cells, null, `${sPath}.cells`, push)) {
        const cellKeys = Object.keys(rawSheet.cells);
        totalCellCount += cellKeys.length;
        if (totalCellCount > studioMaxSheetCells) {
          push(
            `${sPath}.cells`,
            "limit_exceeded",
            `Workbook exceeds maximum of ${studioMaxSheetCells} cells.`,
          );
        } else {
          for (const rawAddr of cellKeys) {
            const parsedAddr = parseA1Ref(rawAddr);
            if (parsedAddr === null) {
              push(
                `${sPath}.cells.${rawAddr}`,
                "invalid_payload",
                `Invalid or out-of-bounds cell reference "${rawAddr}".`,
              );
              continue;
            }
            const validatedCell = validateSheetCell(
              rawSheet.cells[rawAddr],
              `${sPath}.cells.${rawAddr}`,
              push,
              cellOptions,
            );
            if (validatedCell !== null) {
              cells[parsedAddr.canonical] = validatedCell;
            }
          }
        }
      }

      validatedSheets.push({
        sheetId,
        name,
        index: sIdx,
        ...(frozenRows !== null ? { frozenRows } : {}),
        ...(frozenCols !== null ? { frozenCols } : {}),
        ...(columnWidths !== undefined ? { columnWidths } : {}),
        ...(rowHeights !== undefined ? { rowHeights } : {}),
        cells,
      });
    }
  }

  let namedRanges: Array<StudioSheetNamedRange> | undefined;
  if (input.namedRanges !== undefined) {
    if (!Array.isArray(input.namedRanges)) {
      push("namedRanges", "invalid_payload", "namedRanges must be an array.");
    } else if (input.namedRanges.length > studioMaxSheetNamedRanges) {
      push(
        "namedRanges",
        "limit_exceeded",
        `Workbook exceeds maximum of ${studioMaxSheetNamedRanges} named ranges.`,
      );
    } else {
      namedRanges = [];
      const seenNames = new Set<string>();
      for (let i = 0; i < input.namedRanges.length; i += 1) {
        const nrPath = `namedRanges[${i}]`;
        const nr = validateNamedRange(
          input.namedRanges[i],
          nrPath,
          seenSheetIds,
          push,
          namedRangeOptions,
        );
        if (nr === null) {
          continue;
        }
        const dedupeKey = `${nr.scopeSheetId ?? "*"}:${nr.name.toLowerCase()}`;
        if (seenNames.has(dedupeKey)) {
          push(`${nrPath}.name`, "invalid_payload", `Duplicate named range "${nr.name}".`);
          continue;
        }
        seenNames.add(dedupeKey);
        namedRanges.push(nr);
      }
    }
  }

  const validatedCharts: Array<StudioSheetChartBinding> = [];
  const seenChartIds = new Set<string>();
  const rawCharts = input.charts === undefined ? [] : input.charts;
  if (!Array.isArray(rawCharts)) {
    push("charts", "invalid_payload", "Workbook charts must be an array.");
  } else if (rawCharts.length > studioMaxSheetCharts) {
    push("charts", "limit_exceeded", `Workbook exceeds maximum of ${studioMaxSheetCharts} charts.`);
  } else {
    for (let i = 0; i < rawCharts.length; i += 1) {
      const binding = validateChartBinding(rawCharts[i], `charts[${i}]`, seenSheetIds, push);
      if (binding !== null) {
        if (seenChartIds.has(binding.id)) {
          push(`charts[${i}].id`, "invalid_payload", `Duplicate chart binding id "${binding.id}".`);
        } else {
          seenChartIds.add(binding.id);
          validatedCharts.push(binding);
        }
      }
    }
  }

  let ironCalcSnapshotBase64: string | undefined;
  if (input.ironCalcSnapshotBase64 !== undefined) {
    if (typeof input.ironCalcSnapshotBase64 !== "string") {
      push("ironCalcSnapshotBase64", "invalid_payload", "ironCalcSnapshotBase64 must be a string.");
    } else if (input.ironCalcSnapshotBase64.length > studioMaxIronCalcSnapshotBase64Length) {
      push(
        "ironCalcSnapshotBase64",
        "limit_exceeded",
        "ironCalcSnapshotBase64 exceeds maximum allowed length.",
      );
    } else if (
      input.ironCalcSnapshotBase64.length === 0 ||
      input.ironCalcSnapshotBase64.length % 4 !== 0 ||
      !base64Pattern.test(input.ironCalcSnapshotBase64)
    ) {
      push(
        "ironCalcSnapshotBase64",
        "invalid_payload",
        "ironCalcSnapshotBase64 is not valid base64.",
      );
    } else {
      ironCalcSnapshotBase64 = input.ironCalcSnapshotBase64;
    }
  }

  let evaluationSummary: StudioSheetsEvaluationSummary | undefined;
  if (input.evaluationSummary !== undefined) {
    if (!isPlainSheetRecord(input.evaluationSummary)) {
      push("evaluationSummary", "invalid_payload", "evaluationSummary must be an object.");
    } else if (
      checkObjectKeys(input.evaluationSummary, evalSummaryAllowedKeys, "evaluationSummary", push)
    ) {
      const es = input.evaluationSummary;
      if (
        typeof es.evaluatedAt === "string" &&
        es.evaluatedAt.isWellFormed() &&
        !hasControlChars(es.evaluatedAt) &&
        es.evaluatedAt.length <= 64 &&
        typeof es.formulaErrorCount === "number" &&
        Number.isInteger(es.formulaErrorCount) &&
        es.formulaErrorCount >= 0 &&
        typeof es.cellCount === "number" &&
        Number.isInteger(es.cellCount) &&
        es.cellCount >= 0 &&
        typeof es.sheetCount === "number" &&
        Number.isInteger(es.sheetCount) &&
        es.sheetCount >= 0
      ) {
        evaluationSummary = {
          evaluatedAt: es.evaluatedAt,
          formulaErrorCount: es.formulaErrorCount,
          cellCount: es.cellCount,
          sheetCount: es.sheetCount,
        };
      } else {
        push("evaluationSummary", "invalid_payload", "evaluationSummary fields are invalid.");
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      schemaVersion: studioSheetsSchemaVersion,
      sheets: validatedSheets,
      ...(namedRanges !== undefined && namedRanges.length > 0 ? { namedRanges } : {}),
      charts: validatedCharts,
      ...(ironCalcSnapshotBase64 !== undefined ? { ironCalcSnapshotBase64 } : {}),
      ...(evaluationSummary !== undefined ? { evaluationSummary } : {}),
    },
  };
};

/**
 * Resolves a sheet-bound chart definition against the live evaluated cell values
 * of its referenced `sheetId`, producing a validated canonical `StudioChartSpec`.
 */
export const resolveStudioSheetChartSpec = (
  workbook: StudioSheetsWorkbook,
  binding: StudioSheetChartBinding,
): StudioChartSpec | null => {
  const sheet = workbook.sheets.find((s) => s.sheetId === binding.sheetId);
  if (sheet === undefined) {
    return null;
  }
  const categoryRefs = expandA1Range(binding.categoriesRange, studioChartMaxCategories);
  if (categoryRefs === null) {
    return null;
  }
  const categories = categoryRefs.map((addr) => {
    const cell = sheet.cells[addr];
    if (cell === undefined) {
      return "";
    }
    const raw =
      cell.formatted !== undefined && cell.formatted.length > 0
        ? cell.formatted
        : cell.value !== undefined && cell.value !== null
          ? String(cell.value)
          : cell.input;
    let out = "";
    for (const cp of raw) {
      if (out.length + cp.length > studioChartMaxLabelLength) {
        break;
      }
      out += cp;
    }
    return out;
  });

  const series: Array<StudioChartSeries> = [];
  for (const sBinding of binding.seriesRanges) {
    const refs = expandA1Range(sBinding.range, studioChartMaxCategories);
    if (refs === null) {
      return null;
    }
    const values: Array<number | null> = [];
    for (let i = 0; i < categories.length; i += 1) {
      const addr = refs[i];
      if (addr === undefined) {
        values.push(null);
        continue;
      }
      const cell = sheet.cells[addr];
      if (
        cell !== undefined &&
        cell.error == null &&
        typeof cell.value === "number" &&
        Number.isFinite(cell.value)
      ) {
        values.push(cell.value);
      } else {
        values.push(null);
      }
    }
    series.push({
      id: sBinding.id,
      name: sBinding.name,
      values,
      ...(sBinding.color !== undefined ? { color: sBinding.color } : {}),
    });
  }

  let xValues: ReadonlyArray<number> | undefined;
  if (binding.xValuesRange !== undefined) {
    const xRefs = expandA1Range(binding.xValuesRange, studioChartMaxCategories);
    if (xRefs === null) {
      return null;
    }
    const parsedXs: Array<number> = [];
    for (let i = 0; i < categories.length; i += 1) {
      const addr = xRefs[i];
      const cell = addr !== undefined ? sheet.cells[addr] : undefined;
      if (
        cell !== undefined &&
        cell.error == null &&
        typeof cell.value === "number" &&
        Number.isFinite(cell.value)
      ) {
        parsedXs.push(cell.value);
      } else {
        parsedXs.push(i);
      }
    }
    xValues = parsedXs;
  }

  const candidate: StudioChartSpec = {
    id: binding.id,
    kind: binding.kind,
    ...(binding.title !== undefined ? { title: binding.title } : {}),
    ...(binding.subtitle !== undefined ? { subtitle: binding.subtitle } : {}),
    categories,
    series,
    ...(xValues !== undefined ? { xValues } : {}),
    ...(binding.valueAxis !== undefined ? { valueAxis: binding.valueAxis } : {}),
    ...(binding.legendPosition !== undefined ? { legendPosition: binding.legendPosition } : {}),
    ...(binding.showDataLabels !== undefined ? { showDataLabels: binding.showDataLabels } : {}),
    ...(binding.showGridlines !== undefined ? { showGridlines: binding.showGridlines } : {}),
    ...(binding.stacked !== undefined ? { stacked: binding.stacked } : {}),
    ...(binding.palette !== undefined ? { palette: binding.palette } : {}),
  };

  const validated = validateStudioChartSpec(candidate);
  return validated.ok ? validated.value : null;
};

/** Recomputes `.spec` on every chart binding in `workbook.charts` from evaluated cell values. */
export const refreshWorkbookChartSpecs = (workbook: StudioSheetsWorkbook): StudioSheetsWorkbook => {
  if (workbook.charts.length === 0) {
    return workbook;
  }
  const updatedCharts = workbook.charts.map((binding) => {
    const spec = resolveStudioSheetChartSpec(workbook, binding);
    if (spec === null) {
      const { spec: _dropped, ...rest } = binding;
      return rest;
    }
    return { ...binding, spec };
  });
  return { ...workbook, charts: updatedCharts };
};

/** Extracts and strictly validates `envelope.body?.workbook`, returning `null` if absent or invalid. */
export const extractSheetsWorkbookFromEnvelope = (
  envelope: StudioDocumentEnvelope,
): StudioSheetsWorkbook | null => {
  if (envelope.kind !== "sheets" || envelope.body === undefined || !("workbook" in envelope.body)) {
    return null;
  }
  const validated = validateStudioSheetsWorkbook(envelope.body.workbook);
  return validated.ok ? validated.value : null;
};

export {
  applyStudioSheetPatchOps,
  rewriteSheetReferencesInFormula,
  type StudioSheetCellDelta,
  type StudioSheetPatchApplyResult,
} from "./studioSheetsPatch.ts";

export {
  colIndexToLetters,
  colLettersToIndex,
  createDefaultStudioSheetsWorkbook,
  expandA1Range,
  formatA1Ref,
  hasControlChars,
  isPrototypePollutingKey,
  isSafeSheetId,
  isValidNamedRangeName,
  isValidSheetName,
  parseA1Range,
  parseA1Ref,
  type ParsedA1Range,
  type ParsedA1Ref,
  studioMaxIronCalcSnapshotBase64Length,
  studioMaxLongFormulaTotalLength,
  studioMaxRenamedFormulaLength,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetCols,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  studioMaxSheetIdLength,
  studioMaxSheetNamedRanges,
  studioMaxSheetNameLength,
  studioMaxSheetNumberFormatLength,
  studioMaxSheetPatchOps,
  studioMaxSheetRangeExpand,
  studioMaxSheetRowHeight,
  studioMaxSheetRows,
  studioMaxSheets,
  studioMinSheetColumnWidth,
  studioMinSheetRowHeight,
  type StudioSheetCell,
  type StudioSheetCellAlign,
  studioSheetCellAligns,
  type StudioSheetCellPatch,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetChartSeriesBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetPatchOp,
  type StudioSheetPatchPayload,
  type StudioSheetScalarValue,
  type StudioSheetsEvaluationSummary,
  studioSheetsSchemaVersion,
  type StudioSheetsValidationIssue,
  type StudioSheetsValidationIssueCode,
  type StudioSheetsValidationResult,
  type StudioSheetsWorkbook,
} from "./studioSheetsTypes.ts";
