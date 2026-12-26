import { Model } from "@ironcalc/wasm-xlsx";
import {
  studioMaxSheetsWorkerXlsxBytes,
  type SheetsWorkerExportXlsxRequest,
  type SheetsWorkerImportXlsxRequest,
  type SheetsWorkerResponse,
} from "@zeke/shared/StudioSheetsProtocol";
import {
  formatA1Ref,
  hasControlChars,
  isValidNamedRangeName,
  isValidSheetName,
  studioMaxSheetCells,
  studioMaxSheetCols,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  studioMaxSheetNamedRanges,
  studioMaxSheetNameLength,
  studioMaxSheetNumberFormatLength,
  studioMaxSheetRowHeight,
  studioMaxSheetRows,
  studioMaxSheets,
  studioMinSheetColumnWidth,
  studioMinSheetRowHeight,
  studioSheetsSchemaVersion,
  type StudioSheetCell,
  type StudioSheetCellAlign,
  type StudioSheetCellStyle,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";

/**
 * IronCalc WASM `.xlsx` import & export handlers for `studioSheetsWorker.ts`.
 * Imports only `@ironcalc/wasm-xlsx` and Effect-free `@zeke/shared/*` subpaths
 * so worker boot latency stays minimal.
 */

const defaultIronCalcColWidth = 90;
const defaultIronCalcRowHeight = 25;
const hexColorPattern = /^#[0-9a-fA-F]{6}$/;
/** Cumulative expanded-text ceiling before `postMessage` so JSON stays safely below 10 MiB. */
export const studioMaxExpandedWorkbookChars = 6_000_000;

const normalizeResolvedHexColor = (resolved: string): string | undefined => {
  const trimmed = resolved.trim();
  if (hexColorPattern.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) {
    return `#${trimmed.slice(1, 7).toUpperCase()}`;
  }
  return undefined;
};

const stripInvalidControlChars = (value: string): string => {
  if (!hasControlChars(value)) {
    return value;
  }
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      continue;
    }
    out += value[i]!;
  }
  return out;
};

const sanitizeImportedSheetName = (
  rawName: string,
  fallbackIndex: number,
  usedLower: Set<string>,
): { readonly name: string; readonly renamed: boolean } => {
  let candidate = stripInvalidControlChars(rawName)
    .replaceAll(/[:\\/?*[\]]+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "")
    .slice(0, studioMaxSheetNameLength)
    .trim()
    .replace(/^'+|'+$/g, "");
  if (!isValidSheetName(candidate)) {
    candidate = `Sheet${fallbackIndex + 1}`;
  }
  let unique = candidate;
  let suffix = 2;
  while (usedLower.has(unique.toLowerCase())) {
    const tag = ` (${suffix})`;
    unique = `${candidate.slice(0, Math.max(1, studioMaxSheetNameLength - tag.length))}${tag}`;
    suffix += 1;
  }
  usedLower.add(unique.toLowerCase());
  return { name: unique, renamed: unique !== rawName };
};

const extractCellStyleFromModel = (
  model: Model,
  sheetIdx: number,
  row: number,
  col: number,
): {
  readonly numberFormat?: string;
  readonly style?: StudioSheetCellStyle;
  readonly quotePrefix: boolean;
} => {
  const ext = model.getCellStyle(sheetIdx, row, col);
  const rawStyle = ext.style;
  const quotePrefix = rawStyle.quote_prefix;
  const rawFmt = stripInvalidControlChars(rawStyle.num_fmt ?? "").trim();
  const numberFormat =
    rawFmt.length > 0 &&
    rawFmt.toLowerCase() !== "general" &&
    rawFmt.length <= studioMaxSheetNumberFormatLength
      ? rawFmt
      : undefined;

  let bold: boolean | undefined;
  let italic: boolean | undefined;
  let align: StudioSheetCellAlign | undefined;
  let textColor: string | undefined;
  let bgColor: string | undefined;

  if (rawStyle.font?.b) {
    bold = true;
  }
  if (rawStyle.font?.i) {
    italic = true;
  }
  if (rawStyle.font?.color !== undefined) {
    const resolved = normalizeResolvedHexColor(model.resolveColor(rawStyle.font.color));
    if (resolved !== undefined) {
      textColor = resolved;
    }
  }
  if (rawStyle.fill?.color !== undefined) {
    const resolved = normalizeResolvedHexColor(model.resolveColor(rawStyle.fill.color));
    if (resolved !== undefined) {
      bgColor = resolved;
    }
  }
  const hAlign = rawStyle.alignment?.horizontal;
  if (hAlign === "left" || hAlign === "center" || hAlign === "right") {
    align = hAlign;
  }

  const hasStyle =
    bold !== undefined ||
    italic !== undefined ||
    align !== undefined ||
    textColor !== undefined ||
    bgColor !== undefined;

  return {
    quotePrefix,
    ...(numberFormat !== undefined ? { numberFormat } : {}),
    ...(hasStyle
      ? {
          style: {
            ...(bold !== undefined ? { bold } : {}),
            ...(italic !== undefined ? { italic } : {}),
            ...(align !== undefined ? { align } : {}),
            ...(bgColor !== undefined ? { bgColor } : {}),
            ...(textColor !== undefined ? { textColor } : {}),
          },
        }
      : {}),
  };
};

/**
 * Returns true if a literal `.xlsx` string cell (not a formula, without
 * `quote_prefix`) would be re-parsed by IronCalc's `setUserInput` as a formula,
 * number, boolean, error, date, currency, or stripped leading apostrophe unless
 * prefixed with `'`.
 */
const needsQuotePrefixForLiteralText = (raw: string): boolean => {
  if (raw.length === 0) {
    return false;
  }
  if (raw.startsWith("'") || raw.startsWith("=")) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const first = trimmed[0]!;
  if (first === "=" || first === "+" || first === "-" || first === "#" || first === "@") {
    return true;
  }
  if (/^(?:true|false)$/i.test(trimmed)) {
    return true;
  }
  if (/^[0-9.$€£¥₹(]/.test(trimmed)) {
    return true;
  }
  return false;
};

export interface SheetsWorkerXlsxDeps {
  readonly ensureWasmInitialized: () => void;
  readonly isWasmTrapError: (error: unknown) => boolean;
  readonly buildModelTwoPass: (workbook: StudioSheetsWorkbook) => Model;
  readonly readNumericCellExact: (
    model: Model,
    sheetIdx: number,
    row: number,
    col: number,
    input: string,
  ) => { readonly value: number | null; readonly isFormula: boolean };
}

export const handleImportXlsxRequest = (
  req: SheetsWorkerImportXlsxRequest,
  deps: SheetsWorkerXlsxDeps,
): SheetsWorkerResponse => {
  try {
    deps.ensureWasmInitialized();
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      code: "evaluation_failed",
      message: err instanceof Error ? err.message : String(err),
      fatal: true,
    };
  }

  if (req.xlsxBytes.byteLength > studioMaxSheetsWorkerXlsxBytes) {
    return {
      id: req.id,
      ok: false,
      code: "limit_exceeded",
      message: `Workbook exceeds maximum import size of ${Math.floor(studioMaxSheetsWorkerXlsxBytes / (1024 * 1024))} MiB.`,
    };
  }

  let model: Model | null = null;
  try {
    model = Model.fromXlsx(req.xlsxBytes, req.name, "en", "UTC", "en");
    model.evaluate();

    const props = model.getWorksheetsProperties();
    if (props.length === 0) {
      return {
        id: req.id,
        ok: false,
        code: "evaluation_failed",
        message: "Workbook contains no worksheets.",
      };
    }
    if (props.length > studioMaxSheets) {
      return {
        id: req.id,
        ok: false,
        code: "limit_exceeded",
        message: `Workbook has ${props.length} worksheets, exceeding the maximum of ${studioMaxSheets}.`,
      };
    }

    const warnings: Array<string> = [];
    const usedSheetNames = new Set<string>();
    const sanitizedNames: Array<{ readonly name: string; readonly renamed: boolean }> = [];
    let renamedSheetCount = 0;

    // Pass 1: Normalize all sheet names and apply two-pass `model.renameSheet`
    // BEFORE reading cells or defined names so IronCalc rewrites all cross-sheet
    // formulas and defined names to match the sanitized sheet names.
    for (let sIdx = 0; sIdx < props.length; sIdx += 1) {
      const sanitized = sanitizeImportedSheetName(props[sIdx]!.name, sIdx, usedSheetNames);
      sanitizedNames.push(sanitized);
      if (sanitized.renamed) {
        renamedSheetCount += 1;
      }
    }
    if (renamedSheetCount > 0) {
      const nonce = Math.random().toString(36).slice(2, 8);
      for (let sIdx = 0; sIdx < props.length; sIdx += 1) {
        model.renameSheet(sIdx, `__zk_imp_${nonce}_${sIdx}`);
      }
      for (let sIdx = 0; sIdx < props.length; sIdx += 1) {
        model.renameSheet(sIdx, sanitizedNames[sIdx]!.name);
      }
      model.evaluate();
    }

    const sheets: Array<StudioSheetDefinition> = [];
    let totalCellCount = 0;
    let totalExpandedChars = 0;
    let formulaErrorCount = 0;
    let skippedOutOfBoundsRows = 0;

    for (let sIdx = 0; sIdx < props.length; sIdx += 1) {
      const sheetId = `sheet-${sIdx + 1}`;
      const sanitizedName = sanitizedNames[sIdx]!;

      const cells: Record<string, StudioSheetCell> = {};
      const populatedRows = new Set<number>();
      let maxPopulatedCol = 0;

      for (let col = 1; col <= studioMaxSheetCols; col += 1) {
        const rows = model.getRowsWithData(sIdx, col);
        if (rows.length === 0) {
          continue;
        }
        for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
          const row = rows[rIdx]!;
          if (row < 1 || row > studioMaxSheetRows) {
            skippedOutOfBoundsRows += 1;
            continue;
          }
          const cellType = model.getCellType(sIdx, row, col);
          const rawInput = stripInvalidControlChars(model.getCellContent(sIdx, row, col));
          const initialFormatted = stripInvalidControlChars(
            model.getFormattedCellValue(sIdx, row, col),
          );
          if (rawInput.length === 0 && initialFormatted.length === 0 && cellType === 0) {
            continue;
          }

          totalCellCount += 1;
          if (totalCellCount > studioMaxSheetCells) {
            return {
              id: req.id,
              ok: false,
              code: "limit_exceeded",
              message: `Workbook exceeds maximum of ${studioMaxSheetCells.toLocaleString()} populated cells.`,
            };
          }

          const { numberFormat, style, quotePrefix } = extractCellStyleFromModel(
            model,
            sIdx,
            row,
            col,
          );

          let exactNumericValue: number | null = null;
          let input = rawInput.length > 0 ? rawInput : initialFormatted;
          if (cellType === 1) {
            const numMeta = deps.readNumericCellExact(model, sIdx, row, col, rawInput);
            exactNumericValue = numMeta.value;
            // For non-formula numeric cells (including dates/times and custom
            // formats such as `"="yyyy` where `getCellContent` returns formatted
            // text like `"=2023"`, `"01-01-23"`, or `"12:00"`), persist the exact
            // underlying numeric serial as `input` while retaining `numberFormat`
            // separately so rebuilds never lose precision or type.
            if (!numMeta.isFormula && exactNumericValue !== null) {
              input = String(exactNumericValue);
            }
          } else if (cellType === 2 && !quotePrefix && rawInput.length > 0) {
            // Preserve literal `.xlsx` text cells (e.g. `"=1+1"`, `"00123"`,
            // `"TRUE"`, `"'foo"`) verbatim when `buildModelTwoPass` later feeds
            // `input` into `model.setUserInput`.
            const isLiteralStartingWithEquals =
              rawInput.startsWith("=") && rawInput === initialFormatted;
            const isNonFormulaText = !rawInput.startsWith("=");
            if (
              isLiteralStartingWithEquals ||
              (isNonFormulaText && needsQuotePrefixForLiteralText(rawInput))
            ) {
              input = `'${rawInput}`;
            }
          }

          if (input.length > studioMaxSheetFormulaLength) {
            return {
              id: req.id,
              ok: false,
              code: "limit_exceeded",
              message: `Cell ${formatA1Ref(row, col)} exceeds maximum length of ${studioMaxSheetFormulaLength} characters.`,
            };
          }

          let value: StudioSheetCell["value"] = null;
          let error: string | null = null;
          if (cellType === 16) {
            error = initialFormatted.length > 0 ? initialFormatted.slice(0, 64) : "#ERROR!";
            value = null;
            formulaErrorCount += 1;
          } else if (cellType === 4) {
            value = initialFormatted.toUpperCase() === "TRUE";
          } else if (cellType === 2) {
            value = initialFormatted.slice(0, studioMaxSheetFormulaLength);
          } else if (cellType === 1) {
            value = exactNumericValue;
          } else {
            value =
              initialFormatted.length > 0
                ? initialFormatted.slice(0, studioMaxSheetFormulaLength)
                : null;
          }

          const formatted = initialFormatted.slice(0, studioMaxSheetFormulaLength);
          totalExpandedChars +=
            input.length +
            formatted.length +
            (typeof value === "string" ? value.length : 0) +
            (error?.length ?? 0);
          if (totalExpandedChars > studioMaxExpandedWorkbookChars) {
            return {
              id: req.id,
              ok: false,
              code: "limit_exceeded",
              message: `Workbook expanded text exceeds maximum budget (${studioMaxExpandedWorkbookChars.toLocaleString()} characters).`,
            };
          }

          const ref = formatA1Ref(row, col);
          cells[ref] = {
            input,
            value,
            formatted,
            ...(error !== null ? { error } : {}),
            ...(numberFormat !== undefined ? { numberFormat } : {}),
            ...(style !== undefined ? { style } : {}),
          };
          populatedRows.add(row);
          if (col > maxPopulatedCol) {
            maxPopulatedCol = col;
          }
        }
      }

      const rawFrozenRows = model.getFrozenRowsCount(sIdx);
      const rawFrozenCols = model.getFrozenColumnsCount(sIdx);
      const frozenRows = Math.max(0, Math.min(studioMaxSheetFrozenRows, Math.floor(rawFrozenRows)));
      const frozenCols = Math.max(0, Math.min(studioMaxSheetFrozenCols, Math.floor(rawFrozenCols)));

      const columnWidths: Record<string, number> = {};
      for (let c = 1; c <= maxPopulatedCol; c += 1) {
        const width = model.getColumnWidth(sIdx, c);
        if (
          Number.isFinite(width) &&
          Math.abs(width - defaultIronCalcColWidth) > 0.5 &&
          width >= studioMinSheetColumnWidth &&
          width <= studioMaxSheetColumnWidth
        ) {
          columnWidths[String(c)] = Math.round(width * 10) / 10;
        }
      }

      const rowHeights: Record<string, number> = {};
      for (const r of populatedRows) {
        const height = model.getRowHeight(sIdx, r);
        if (
          Number.isFinite(height) &&
          Math.abs(height - defaultIronCalcRowHeight) > 0.5 &&
          height >= studioMinSheetRowHeight &&
          height <= studioMaxSheetRowHeight
        ) {
          rowHeights[String(r)] = Math.round(height * 10) / 10;
        }
      }

      sheets.push({
        sheetId,
        name: sanitizedName.name,
        index: sIdx,
        ...(frozenRows > 0 ? { frozenRows } : {}),
        ...(frozenCols > 0 ? { frozenCols } : {}),
        ...(Object.keys(columnWidths).length > 0 ? { columnWidths } : {}),
        ...(Object.keys(rowHeights).length > 0 ? { rowHeights } : {}),
        cells,
      });
    }

    const definedNames = model.getDefinedNameList();
    const namedRanges: Array<StudioSheetNamedRange> = [];
    const seenNamedRangeKeys = new Set<string>();
    let skippedNamedRanges = 0;
    let nameProbeModel: Model | null = null;
    try {
      if (definedNames.length > 0) {
        nameProbeModel = new Model("probe", "en", "UTC", "en");
      }
      for (let dnIdx = 0; dnIdx < definedNames.length; dnIdx += 1) {
        const dn = definedNames[dnIdx]!;
        const name = dn.name.trim();
        const formula = stripInvalidControlChars(dn.formula).trim();
        const normalizedFormula = formula.replace(/^=+/, "").trim();
        const scopeIdx =
          typeof dn.scope === "number" && dn.scope >= 0 && dn.scope < sheets.length
            ? dn.scope
            : null;
        const scopeSheet = scopeIdx !== null ? sheets[scopeIdx] : undefined;
        if (
          !isValidNamedRangeName(name) ||
          normalizedFormula.length === 0 ||
          formula.length > studioMaxSheetFormulaLength ||
          (dn.scope !== undefined && scopeSheet === undefined)
        ) {
          skippedNamedRanges += 1;
          continue;
        }
        // Verify IronCalc accepts BOTH the identifier (catching legacy names like
        // `TAX2026`, `A60000`, `R1C1`, `TRUE`) and the formula (filtering out
        // `#REF!`, external links, and multi-area `_xlnm.Print_Area` ranges).
        let definedNameAccepted = false;
        try {
          nameProbeModel?.isValidDefinedName(name, null, "Sheet1!$A$1");
          model.isValidDefinedName(`__zk_dn_probe_${dnIdx}`, scopeIdx, normalizedFormula);
          definedNameAccepted = true;
        } catch {
          definedNameAccepted = false;
        }
        if (!definedNameAccepted) {
          skippedNamedRanges += 1;
          continue;
        }
        const dedupeKey = `${name.toLowerCase()}::${scopeSheet?.sheetId ?? "*"}`;
        if (seenNamedRangeKeys.has(dedupeKey)) {
          continue;
        }
        if (namedRanges.length >= studioMaxSheetNamedRanges) {
          skippedNamedRanges += 1;
          continue;
        }
        seenNamedRangeKeys.add(dedupeKey);
        namedRanges.push({
          name,
          formula,
          ...(scopeSheet !== undefined ? { scopeSheetId: scopeSheet.sheetId } : {}),
        });
      }
    } finally {
      try {
        nameProbeModel?.free();
      } catch {
        // Ignore scratch probe teardown failures.
      }
    }

    if (renamedSheetCount > 0) {
      warnings.push(
        `Normalized ${renamedSheetCount} worksheet ${renamedSheetCount === 1 ? "name" : "names"} to satisfy Studio sheet naming rules.`,
      );
    }
    if (skippedOutOfBoundsRows > 0) {
      warnings.push(
        `Skipped ${skippedOutOfBoundsRows} ${skippedOutOfBoundsRows === 1 ? "cell" : "cells"} beyond row ${studioMaxSheetRows.toLocaleString()}.`,
      );
    }
    if (skippedNamedRanges > 0) {
      warnings.push(
        `Skipped ${skippedNamedRanges} built-in or unsupported defined ${skippedNamedRanges === 1 ? "name" : "names"} during import.`,
      );
    }

    // Omit `ironCalcSnapshotBase64` here: `studioSheetsHandler.prepareEnvelope`
    // evaluates and records a fresh trusted snapshot digest on document creation.
    const workbook: StudioSheetsWorkbook = {
      schemaVersion: studioSheetsSchemaVersion,
      sheets,
      ...(namedRanges.length > 0 ? { namedRanges } : {}),
      charts: [],
      evaluationSummary: {
        evaluatedAt: new Date().toISOString(),
        formulaErrorCount,
        cellCount: totalCellCount,
        sheetCount: sheets.length,
      },
    };

    return {
      id: req.id,
      ok: true,
      op: "import_xlsx",
      workbook,
      warnings,
      hiddenSheetIds: sheets
        .filter((_sheet, index) => props[index]!.state.toLowerCase() !== "visible")
        .map((sheet) => sheet.sheetId),
    };
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      code: "evaluation_failed",
      message: err instanceof Error ? err.message : String(err),
      ...(deps.isWasmTrapError(err) ? { fatal: true } : {}),
    };
  } finally {
    try {
      model?.free();
    } catch {
      // Ignore post-trap WASM cleanup failures; worker recycling handles teardown.
    }
  }
};

export const handleExportXlsxRequest = (
  req: SheetsWorkerExportXlsxRequest,
  deps: SheetsWorkerXlsxDeps,
): SheetsWorkerResponse => {
  try {
    deps.ensureWasmInitialized();
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      code: "evaluation_failed",
      message: err instanceof Error ? err.message : String(err),
      fatal: true,
    };
  }

  let model: Model | null = null;
  try {
    model = deps.buildModelTwoPass(req.workbook);
    model.setName(req.name);
    model.evaluate();
    const xlsxBytes = model.toXlsx();
    if (xlsxBytes.byteLength > studioMaxSheetsWorkerXlsxBytes) {
      return {
        id: req.id,
        ok: false,
        code: "limit_exceeded",
        message: `Exported .xlsx workbook exceeds maximum size of ${Math.floor(studioMaxSheetsWorkerXlsxBytes / (1024 * 1024))} MiB.`,
      };
    }

    const warnings: Array<string> = [];
    if (req.workbook.charts.length > 0) {
      const n = req.workbook.charts.length;
      warnings.push(
        `${n} Studio-native ${n === 1 ? "chart" : "charts"} cannot be embedded as OOXML charts in .xlsx exports and ${n === 1 ? "was" : "were"} not included.`,
      );
    }

    return {
      id: req.id,
      ok: true,
      op: "export_xlsx",
      xlsxBytes,
      warnings,
    };
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      code: "evaluation_failed",
      message: err instanceof Error ? err.message : String(err),
      ...(deps.isWasmTrapError(err) ? { fatal: true } : {}),
    };
  } finally {
    try {
      model?.free();
    } catch {
      // Ignore post-trap WASM cleanup failures; worker recycling handles teardown.
    }
  }
};
