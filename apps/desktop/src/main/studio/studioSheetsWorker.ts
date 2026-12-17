import { initSync, Model } from "@ironcalc/wasm-xlsx";
import {
  isSheetsWorkerRequest,
  type SheetsWorkerEvaluateRequest,
  type SheetsWorkerResponse,
} from "@zeke/shared/StudioSheetsProtocol";
import {
  parseA1Ref,
  refreshWorkbookChartSpecs,
  studioMaxIronCalcSnapshotBase64Length,
  type StudioSheetCell,
  type StudioSheetCellDelta,
  type StudioSheetCellStyle,
  type StudioSheetDefinition,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parentPort as workerParentPort } from "node:worker_threads";
import {
  handleExportXlsxRequest,
  handleImportXlsxRequest,
  studioMaxExpandedWorkbookChars,
} from "./studioSheetsWorkerXlsx.ts";

/**
 * Isolated off-thread / utility-process IronCalc WASM worker
 * (`out/main/studioSheetsWorker.js`).
 *
 * Security & packaging invariants:
 * - Loads `ironcalc_wasm_bg.wasm` strictly from local disk (`readFileSync` +
 *   `initSync({ module })`): zero `fetch()`, zero network access, works
 *   offline in dev, Vitest, and packaged `app.asar`.
 * - Runs in Electron `utilityProcess.fork(...)` over `process.parentPort` in
 *   production/dev Electron, and in `node:worker_threads` over
 *   `workerParentPort` in plain Node / Vitest.
 * - Always executes the Two-Pass Sheet Creation invariant (create & rename ALL
 *   sheets BEFORE populating any cells or named ranges) so cross-sheet formulas
 *   never fail with `#REF!` or `#NAME?`.
 * - Always calls `model.free()` in `finally` to prevent WASM memory leaks.
 */

let wasmInitialized = false;

const resolveIronCalcWasmPath = (): string => {
  const adjacent = path.join(import.meta.dirname, "ironcalc_wasm_bg.wasm");
  if (existsSync(adjacent)) {
    return adjacent;
  }
  const require = createRequire(import.meta.url);
  return require.resolve("@ironcalc/wasm-xlsx/wasm_bg.wasm");
};

const ensureWasmInitialized = (): void => {
  if (wasmInitialized) {
    return;
  }
  const wasmPath = resolveIronCalcWasmPath();
  const wasmBytes = readFileSync(wasmPath);
  initSync({ module: wasmBytes });
  wasmInitialized = true;
};

const isWasmTrapError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "RuntimeError" ||
    error.message.includes("unreachable") ||
    error.message.includes("memory access out of bounds"));

const decodeBase64Bytes = (base64: string): Uint8Array => {
  if (
    base64.length === 0 ||
    base64.length > studioMaxIronCalcSnapshotBase64Length ||
    base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
  ) {
    throw new Error("Invalid base64 encoding for IronCalc snapshot.");
  }
  return new Uint8Array(Buffer.from(base64, "base64"));
};

const applyCellStyle = (
  model: Model,
  sheetIdx: number,
  row: number,
  col: number,
  numberFormat: string | undefined,
  style: StudioSheetCellStyle | undefined,
): void => {
  const area = { sheet: sheetIdx, row, column: col, width: 1, height: 1 };
  if (numberFormat !== undefined) {
    model.updateRangeStyle(area, "num_fmt", numberFormat);
  }
  if (style === undefined) {
    return;
  }
  if (style.bold !== undefined) {
    model.updateRangeStyle(area, "font.b", style.bold ? "true" : "false");
  }
  if (style.italic !== undefined) {
    model.updateRangeStyle(area, "font.i", style.italic ? "true" : "false");
  }
  if (style.textColor !== undefined) {
    model.updateRangeStyle(area, "font.color", style.textColor);
  }
  if (style.bgColor !== undefined) {
    model.updateRangeStyle(area, "fill.bg_color", style.bgColor);
  }
  if (style.align !== undefined) {
    model.updateRangeStyle(area, "alignment.horizontal", style.align);
  }
};

/**
 * Pass 1: Create and rename ALL sheets before inserting any cells or defined
 * names so cross-sheet formulas (e.g. `=Hiring!G5`) resolve cleanly regardless
 * of sheet order or swaps with default `"Sheet1"`/`"Sheet2"` names.
 */
const buildModelTwoPass = (workbook: StudioSheetsWorkbook): Model => {
  const model = new Model("Workbook", "en", "UTC", "en");
  try {
    const sheets = workbook.sheets;
    for (let i = 1; i < sheets.length; i += 1) {
      model.newSheet();
    }
    // Assign collision-free temporary names first so permutations like swapping
    // "Sheet1" and "Sheet2" or sheets literally named "__zk_tmp_..." never collide.
    const reservedNames = new Set<string>(sheets.map((s) => s.name.toLowerCase()));
    for (let i = 1; i <= sheets.length + 1; i += 1) {
      reservedNames.add(`sheet${i}`);
    }
    let tmpSeq = 0;
    for (let i = 0; i < sheets.length; i += 1) {
      let tmpName = `__zk_tmp_${tmpSeq}`;
      while (reservedNames.has(tmpName)) {
        tmpSeq += 1;
        tmpName = `__zk_tmp_${tmpSeq}`;
      }
      reservedNames.add(tmpName);
      tmpSeq += 1;
      model.renameSheet(i, tmpName);
    }
    for (let i = 0; i < sheets.length; i += 1) {
      model.renameSheet(i, sheets[i]!.name);
    }

    // Pass 2: Populate named ranges, cells, styles/formats, freeze panes, and dimensions.
    model.pauseEvaluation();

    if (workbook.namedRanges !== undefined && workbook.namedRanges.length > 0) {
      const sheetIndexById = new Map<string, number>(sheets.map((s, idx) => [s.sheetId, idx]));
      for (const nr of workbook.namedRanges) {
        const scopeIdx =
          nr.scopeSheetId !== undefined ? (sheetIndexById.get(nr.scopeSheetId) ?? null) : null;
        // IronCalc's `newDefinedName` expects bare formula expressions without a leading "=".
        const normalizedFormula = nr.formula.trim().replace(/^=+/, "").trim();
        model.newDefinedName(nr.name, scopeIdx, normalizedFormula);
      }
    }

    for (let sIdx = 0; sIdx < sheets.length; sIdx += 1) {
      const sheet = sheets[sIdx]!;
      for (const [addr, cell] of Object.entries(sheet.cells)) {
        const ref = parseA1Ref(addr);
        if (ref === null) {
          continue;
        }
        model.setUserInput(sIdx, ref.row, ref.col, cell.input);
        // Apply cell styles & number formats BEFORE `model.evaluate()` so full two-pass
        // rebuilds and snapshot fast-path produce identical formatting inheritance.
        if (cell.numberFormat !== undefined || cell.style !== undefined) {
          applyCellStyle(model, sIdx, ref.row, ref.col, cell.numberFormat, cell.style);
        }
      }
      if (sheet.frozenRows !== undefined && sheet.frozenRows > 0) {
        model.setFrozenRowsCount(sIdx, sheet.frozenRows);
      }
      if (sheet.frozenCols !== undefined && sheet.frozenCols > 0) {
        model.setFrozenColumnsCount(sIdx, sheet.frozenCols);
      }
      if (sheet.columnWidths !== undefined) {
        for (const [colKey, width] of Object.entries(sheet.columnWidths)) {
          const col = Number.parseInt(colKey, 10);
          if (Number.isInteger(col) && col >= 1) {
            model.setColumnsWidth(sIdx, col, col, width);
          }
        }
      }
      if (sheet.rowHeights !== undefined) {
        for (const [rowKey, height] of Object.entries(sheet.rowHeights)) {
          const row = Number.parseInt(rowKey, 10);
          if (Number.isInteger(row) && row >= 1) {
            model.setRowsHeight(sIdx, row, row, height);
          }
        }
      }
    }

    model.resumeEvaluation();
    return model;
  } catch (err) {
    model.free();
    throw err;
  }
};

const tryHydrateSnapshotWithDeltas = (
  workbook: StudioSheetsWorkbook,
  baseSnapshotBase64: string,
  cellDeltas: ReadonlyArray<StudioSheetCellDelta>,
): Model | null => {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Bytes(baseSnapshotBase64);
  } catch {
    return null;
  }
  let model: Model;
  try {
    model = Model.fromBytes(bytes, "en");
  } catch (err) {
    if (isWasmTrapError(err)) {
      throw err;
    }
    return null;
  }
  try {
    const props = model.getWorksheetsProperties();
    if (props.length !== workbook.sheets.length) {
      model.free();
      return null;
    }
    for (let i = 0; i < props.length; i += 1) {
      if (props[i]!.name !== workbook.sheets[i]!.name) {
        model.free();
        return null;
      }
    }
    model.pauseEvaluation();
    for (const delta of cellDeltas) {
      if (delta.cleared) {
        model.rangeClearAll(delta.sheetIndex, delta.row, delta.col, delta.row, delta.col);
      } else {
        // Reset any previously auto-inferred format (e.g. replacing `50%` with `2`)
        // BEFORE `setUserInput` when the IR carries no explicit `numberFormat` so
        // snapshot hydration matches full rebuilds (while still letting `setUserInput`
        // infer a format if the new input itself carries one, e.g. `$10` or `25%`).
        if (delta.numberFormat === undefined || delta.numberFormat === null) {
          model.updateRangeStyle(
            { sheet: delta.sheetIndex, row: delta.row, column: delta.col, width: 1, height: 1 },
            "num_fmt",
            "General",
          );
        }
        model.setUserInput(delta.sheetIndex, delta.row, delta.col, delta.input);
        applyCellStyle(
          model,
          delta.sheetIndex,
          delta.row,
          delta.col,
          delta.numberFormat ?? undefined,
          delta.style ?? undefined,
        );
      }
    }
    model.resumeEvaluation();
    return model;
  } catch (err) {
    model.free();
    if (isWasmTrapError(err)) {
      throw err;
    }
    return null;
  }
};

// Single-digit exponent (`E+0`) avoids an IronCalc WASM bug where `E+00`
// misformats 3-digit exponents (`1e100` -> `E+10100`).
const exactNumericReadbackFormat = "0.00000000000000E+0";

const readNumericCellExact = (
  model: Model,
  sheetIdx: number,
  row: number,
  col: number,
  input: string,
): { readonly value: number | null; readonly isFormula: boolean } => {
  const prevFmt = model.getCellStyle(sheetIdx, row, col).style.num_fmt;
  // Only take the `getCellContent` fast-path for unformatted / General cells:
  // custom date/time formats like `"yyyy"`, `"mm"`, `"dd"`, `"yyyymmdd"`, or
  // `"="yyyy` cause `getCellContent` to return formatted text (e.g. `"2023"` or
  // `"=2023"`) instead of the underlying Excel serial number (`44927.5`).
  if (!input.startsWith("=") && (prevFmt.length === 0 || prevFmt.toLowerCase() === "general")) {
    const content = model.getCellContent(sheetIdx, row, col);
    if (content.length > 0) {
      const parsed = Number(content);
      if (Number.isFinite(parsed)) {
        return { value: parsed, isFormula: false };
      }
    }
  }
  // Read the underlying numeric result independently of display formatting
  // (including rounding formats like "0.00", currency/percent, hidden ";;;",
  // custom date/literal formats like `"="yyyy`, and General-rounded decimals/large
  // integers) at full 15-digit Excel scientific precision, then restore `prevFmt`.
  const area = { sheet: sheetIdx, row, column: col, width: 1, height: 1 };
  model.updateRangeStyle(area, "num_fmt", exactNumericReadbackFormat);
  try {
    // Under a plain numeric format, `getCellContent` starts with `=` if and only
    // if the cell actually holds a formula (not a formatted literal like `"="yyyy`).
    const isFormula = model.getCellContent(sheetIdx, row, col).startsWith("=");
    const plain = model.getFormattedCellValue(sheetIdx, row, col);
    if (plain.length === 0) {
      return { value: null, isFormula };
    }
    const parsedPlain = Number(plain);
    return { value: Number.isFinite(parsedPlain) ? parsedPlain : null, isFormula };
  } finally {
    model.updateRangeStyle(area, "num_fmt", prevFmt.length > 0 ? prevFmt : "General");
  }
};

const readNumericValueExact = (
  model: Model,
  sheetIdx: number,
  row: number,
  col: number,
  input: string,
): number | null => readNumericCellExact(model, sheetIdx, row, col, input).value;

const evaluateWorkbookRequest = (req: SheetsWorkerEvaluateRequest): SheetsWorkerResponse => {
  const tStart = performance.now();
  try {
    ensureWasmInitialized();
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      code: "evaluation_failed",
      message: err instanceof Error ? err.message : String(err),
      fatal: true,
    };
  }

  const { workbook } = req;

  // Explicitly validate caller-supplied binary snapshots when requested so corrupt
  // snapshots are always rejected cleanly with a typed error.
  if (req.verifySnapshot === true && workbook.ironCalcSnapshotBase64 !== undefined) {
    let probe: Model | null = null;
    try {
      const bytes = decodeBase64Bytes(workbook.ironCalcSnapshotBase64);
      probe = Model.fromBytes(bytes, "en");
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        code: "corrupt_snapshot",
        message: `Workbook IronCalc snapshot is invalid or corrupted: ${err instanceof Error ? err.message : String(err)}`,
        ...(isWasmTrapError(err) ? { fatal: true } : {}),
      };
    } finally {
      probe?.free();
    }
  }

  let model: Model | null = null;
  try {
    const tHydrate0 = performance.now();
    let usedSnapshotFastPath = false;
    if (req.baseSnapshotBase64 !== undefined && req.cellDeltas !== undefined) {
      model = tryHydrateSnapshotWithDeltas(workbook, req.baseSnapshotBase64, req.cellDeltas);
      usedSnapshotFastPath = model !== null;
    }
    if (model === null) {
      model = buildModelTwoPass(workbook);
    }
    const tHydrate1 = performance.now();

    model.evaluate();
    const tEval1 = performance.now();

    let formulaErrorCount = 0;
    let cellCount = 0;
    let totalExpandedChars = 0;

    const evaluatedSheets: Array<StudioSheetDefinition> = [];
    for (let sIdx = 0; sIdx < workbook.sheets.length; sIdx += 1) {
      const sheet = workbook.sheets[sIdx]!;
      const nextCells: Record<string, StudioSheetCell> = {};

      for (const [addr, cell] of Object.entries(sheet.cells)) {
        const ref = parseA1Ref(addr);
        if (ref === null) {
          continue;
        }
        cellCount += 1;
        const cellType = model.getCellType(sIdx, ref.row, ref.col);
        const initialFormatted = model.getFormattedCellValue(sIdx, ref.row, ref.col);

        let value: StudioSheetCell["value"] = null;
        let error: string | null = null;

        if (cellType === 16) {
          error = initialFormatted.length > 0 ? initialFormatted : "#ERROR!";
          value = null;
          formulaErrorCount += 1;
        } else if (cellType === 4) {
          value = initialFormatted.toUpperCase() === "TRUE";
        } else if (cellType === 2) {
          value = initialFormatted;
        } else if (cellType === 1) {
          value = readNumericValueExact(model, sIdx, ref.row, ref.col, cell.input);
        } else {
          value = initialFormatted.length > 0 ? initialFormatted : null;
        }

        totalExpandedChars +=
          cell.input.length +
          initialFormatted.length +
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

        nextCells[ref.canonical] = {
          input: cell.input,
          value,
          formatted: initialFormatted,
          ...(error !== null ? { error } : {}),
          ...(cell.numberFormat !== undefined ? { numberFormat: cell.numberFormat } : {}),
          ...(cell.style !== undefined ? { style: cell.style } : {}),
        };
      }

      evaluatedSheets.push({
        sheetId: sheet.sheetId,
        name: sheet.name,
        index: sIdx,
        ...(sheet.frozenRows !== undefined ? { frozenRows: sheet.frozenRows } : {}),
        ...(sheet.frozenCols !== undefined ? { frozenCols: sheet.frozenCols } : {}),
        ...(sheet.columnWidths !== undefined ? { columnWidths: sheet.columnWidths } : {}),
        ...(sheet.rowHeights !== undefined ? { rowHeights: sheet.rowHeights } : {}),
        cells: nextCells,
      });
    }

    let ironCalcSnapshotBase64: string | undefined;
    if (req.includeSnapshot !== false) {
      const snapBytes = model.toBytes();
      const b64 = Buffer.from(snapBytes).toString("base64");
      if (b64.length <= studioMaxIronCalcSnapshotBase64Length) {
        ironCalcSnapshotBase64 = b64;
      }
    }

    const baseEvaluated: StudioSheetsWorkbook = {
      schemaVersion: workbook.schemaVersion,
      sheets: evaluatedSheets,
      ...(workbook.namedRanges !== undefined && workbook.namedRanges.length > 0
        ? { namedRanges: workbook.namedRanges }
        : {}),
      charts: workbook.charts,
      ...(ironCalcSnapshotBase64 !== undefined ? { ironCalcSnapshotBase64 } : {}),
      evaluationSummary: {
        evaluatedAt: new Date().toISOString(),
        formulaErrorCount,
        cellCount,
        sheetCount: evaluatedSheets.length,
      },
    };

    const withCharts = refreshWorkbookChartSpecs(baseEvaluated);
    const tEnd = performance.now();

    return {
      id: req.id,
      ok: true,
      op: "evaluate_workbook",
      workbook: withCharts,
      timingMs: {
        hydrateMs: Math.round((tHydrate1 - tHydrate0) * 100) / 100,
        evaluateMs: Math.round((tEval1 - tHydrate1) * 100) / 100,
        readbackMs: Math.round((tEnd - tEval1) * 100) / 100,
        totalMs: Math.round((tEnd - tStart) * 100) / 100,
        usedSnapshotFastPath,
      },
    };
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      code: "evaluation_failed",
      message: err instanceof Error ? err.message : String(err),
      ...(isWasmTrapError(err) ? { fatal: true } : {}),
    };
  } finally {
    model?.free();
  }
};

const xlsxDeps = {
  ensureWasmInitialized,
  isWasmTrapError,
  buildModelTwoPass,
  readNumericCellExact,
};

const handleRequest = (raw: unknown, reply: (message: SheetsWorkerResponse) => void): void => {
  if (!isSheetsWorkerRequest(raw)) {
    return;
  }
  if (raw.op === "ping") {
    try {
      ensureWasmInitialized();
      reply({ id: raw.id, ok: true, op: "ping", wasmReady: wasmInitialized });
    } catch (err) {
      reply({
        id: raw.id,
        ok: false,
        code: "evaluation_failed",
        message: err instanceof Error ? err.message : String(err),
        fatal: true,
      });
    }
    return;
  }
  if (raw.op === "import_xlsx") {
    reply(handleImportXlsxRequest(raw, xlsxDeps));
    return;
  }
  if (raw.op === "export_xlsx") {
    reply(handleExportXlsxRequest(raw, xlsxDeps));
    return;
  }
  reply(evaluateWorkbookRequest(raw));
};

const electronPort = process.parentPort;
if (electronPort !== undefined) {
  // Electron's `process.parentPort` Mojo listener does not keep Node's event loop
  // alive on its own, so hold a ref'd keepalive handle until terminated by Main.
  const keepAlive = setInterval(() => undefined, 60_000);
  const shutdown = () => {
    clearInterval(keepAlive);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.once("disconnect", shutdown);
  electronPort.on("message", (event: { readonly data: unknown }) => {
    handleRequest(event.data, (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron ParentPort.postMessage takes no targetOrigin
      electronPort.postMessage(message);
    });
  });
} else if (workerParentPort !== null) {
  const nodePort = workerParentPort;
  nodePort.on("message", (raw: unknown) => {
    handleRequest(raw, (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads MessagePort.postMessage takes no targetOrigin
      nodePort.postMessage(message);
    });
  });
}
