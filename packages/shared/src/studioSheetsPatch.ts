import {
  checkObjectKeys,
  isPlainSheetRecord,
  normalizeColumnWidthKey,
  validateCellStyle,
  validateChartBinding,
  validateSheetCell,
} from "./studioSheets.ts";
import {
  hasControlChars,
  isSafeSheetId,
  isValidNamedRangeName,
  isValidSheetName,
  parseA1Ref,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  studioMaxSheetNamedRanges,
  studioMaxSheetNumberFormatLength,
  studioMaxSheetPatchOps,
  studioMaxSheetRowHeight,
  studioMaxSheetRows,
  studioMaxSheets,
  studioMinSheetColumnWidth,
  studioMinSheetRowHeight,
  type StudioSheetCell,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetsValidationIssue,
  type StudioSheetsValidationIssueCode,
  type StudioSheetsWorkbook,
} from "./studioSheetsTypes.ts";

/**
 * Pure, Effect-free targeted patch applicator for Native Sheets workbooks.
 *
 * Applies incremental edits (`set_cell`, `set_cells`, `add_sheet`,
 * `rename_sheet`, `delete_sheet`, `reorder_sheets`, `set_freeze`,
 * `set_column_width`, `set_row_height`, `set_named_range`,
 * `remove_named_range`, `upsert_sheet_chart`, `remove_sheet_chart`) while
 * preserving stable `sheetId`s, enforcing all workbook limits, and recording
 * whether fast snapshot-delta recalculation is eligible.
 */

export interface StudioSheetCellDelta {
  readonly sheetIndex: number;
  readonly row: number;
  readonly col: number;
  readonly input: string;
  readonly cleared: boolean;
  readonly numberFormat?: string | null;
  readonly style?: StudioSheetCellStyle | null;
}

export type StudioSheetPatchApplyResult =
  | {
      readonly ok: true;
      readonly workbook: StudioSheetsWorkbook;
      readonly removedChartIds: ReadonlyArray<string>;
      readonly structuralChange: boolean;
      readonly cellDeltas: ReadonlyArray<StudioSheetCellDelta>;
    }
  | {
      readonly ok: false;
      readonly code: StudioSheetsValidationIssueCode;
      readonly message: string;
    };

const cellPatchAllowedKeys: ReadonlySet<string> = new Set(["input", "numberFormat", "style"]);

const fail = (
  code: StudioSheetsValidationIssueCode,
  message: string,
): StudioSheetPatchApplyResult => ({ ok: false, code, message });

const applySingleCellPatch = (
  existing: StudioSheetCell | undefined,
  rawPatch: unknown,
  path: string,
):
  | { readonly ok: true; readonly next: StudioSheetCell | null }
  | {
      readonly ok: false;
      readonly code: StudioSheetsValidationIssueCode;
      readonly message: string;
    } => {
  if (rawPatch === null) {
    return { ok: true, next: null };
  }
  if (!isPlainSheetRecord(rawPatch)) {
    return { ok: false, code: "invalid_payload", message: `${path} must be an object or null.` };
  }
  const issues: Array<StudioSheetsValidationIssue> = [];
  const push = (p: string, code: StudioSheetsValidationIssueCode, message: string) => {
    issues.push({ path: p, code, message });
  };
  if (!checkObjectKeys(rawPatch, cellPatchAllowedKeys, path, push)) {
    const first = issues[0]!;
    return { ok: false, code: first.code, message: first.message };
  }

  let input: string | null = existing?.input ?? "";
  if ("input" in rawPatch && rawPatch.input !== undefined) {
    if (rawPatch.input === null) {
      input = null;
    } else if (
      typeof rawPatch.input !== "string" ||
      !rawPatch.input.isWellFormed() ||
      hasControlChars(rawPatch.input)
    ) {
      return {
        ok: false,
        code: "invalid_payload",
        message: `${path}.input must be a valid string.`,
      };
    } else if (rawPatch.input.length > studioMaxSheetFormulaLength) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `${path}.input exceeds ${studioMaxSheetFormulaLength} characters.`,
      };
    } else {
      input = rawPatch.input;
    }
  }

  let numberFormat: string | undefined = existing?.numberFormat;
  if ("numberFormat" in rawPatch && rawPatch.numberFormat !== undefined) {
    if (rawPatch.numberFormat === null) {
      numberFormat = undefined;
    } else if (
      typeof rawPatch.numberFormat !== "string" ||
      !rawPatch.numberFormat.isWellFormed() ||
      hasControlChars(rawPatch.numberFormat) ||
      rawPatch.numberFormat.length === 0
    ) {
      return {
        ok: false,
        code: "invalid_payload",
        message: `${path}.numberFormat must be a non-empty string or null.`,
      };
    } else if (rawPatch.numberFormat.length > studioMaxSheetNumberFormatLength) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `${path}.numberFormat exceeds ${studioMaxSheetNumberFormatLength} characters.`,
      };
    } else {
      numberFormat = rawPatch.numberFormat;
    }
  }

  let style: StudioSheetCellStyle | undefined = existing?.style;
  if ("style" in rawPatch && rawPatch.style !== undefined) {
    if (rawPatch.style === null) {
      style = undefined;
    } else {
      const validatedStyle = validateCellStyle(rawPatch.style, `${path}.style`, push);
      if (issues.length > 0) {
        const first = issues[0]!;
        return { ok: false, code: first.code, message: first.message };
      }
      style =
        validatedStyle !== undefined && Object.keys(validatedStyle).length > 0
          ? validatedStyle
          : undefined;
    }
  }

  if (input === null || (input.length === 0 && numberFormat === undefined && style === undefined)) {
    return { ok: true, next: null };
  }

  return {
    ok: true,
    next: {
      input,
      ...(numberFormat !== undefined ? { numberFormat } : {}),
      ...(style !== undefined ? { style } : {}),
    },
  };
};

const generateUniqueSheetId = (existingIds: ReadonlySet<string>): string => {
  for (let n = 1; n <= 10_000; n += 1) {
    const candidate = `sheet-${n}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `sheet-${Date.now()}`;
};

const a1RefLikePattern = /^[A-Za-z]{1,3}[0-9]+$/;
const r1c1LikePattern = /^[Rr][0-9]*[Cc][0-9]*$/;
const unquotedSheetNamePattern = /^[A-Za-z_][A-Za-z0-9_.]*$/;

const needsSheetNameQuoting = (name: string): boolean => {
  if (!unquotedSheetNamePattern.test(name)) {
    return true;
  }
  const upper = name.toUpperCase();
  if (upper === "TRUE" || upper === "FALSE") {
    return true;
  }
  return a1RefLikePattern.test(name) || r1c1LikePattern.test(name);
};

const escapeQuotedSheetName = (name: string): string => name.replaceAll("'", "''");

const formatSheetPrefix = (name: string): string =>
  needsSheetNameQuoting(name) ? `'${escapeQuotedSheetName(name)}'` : name;

const isUnquotedSheetIdentChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 46 || // .
    code >= 128
  );
};

/**
 * Rewrites Excel sheet references (`OldName!A1`, `'Old Name'!A1`, and 3D sheet
 * ranges like `OldName:Sheet3!A1` or `'Old Name:Sheet 3'!A1`) in a formula or
 * named-range expression while leaving double-quoted string literals and
 * non-matching identifiers untouched.
 */
export const rewriteSheetReferencesInFormula = (
  formula: string,
  oldName: string,
  newName: string,
): string => {
  if (oldName === newName) {
    return formula;
  }
  const oldLower = oldName.toLowerCase();
  return renameSheetsInFormula(formula, (name) =>
    name.toLowerCase() === oldLower ? newName : undefined,
  );
};

/**
 * {@link rewriteSheetReferencesInFormula} for many sheets in one pass:
 * each sheet reference whose name `renamed` gives a new name for (it
 * answers `undefined` for a name to keep) reads by that name. Time is
 * linear in the formula's length, whatever text it holds.
 */
export const renameSheetsInFormula = (
  formula: string,
  renamed: (name: string) => string | undefined,
): string => {
  if (formula.length === 0) {
    return formula;
  }
  let out = "";
  let i = 0;

  while (i < formula.length) {
    const ch = formula[i]!;

    // 1. Skip double-quoted string literals (`"..."`, with `""` escapes).
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < formula.length) {
        if (formula[i] === '"') {
          if (formula[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += formula.slice(start, i);
      continue;
    }

    // 2. Single-quoted sheet reference (`'Sheet Name'!` or `'Sheet 1:Sheet 3'!`).
    if (ch === "'") {
      const start = i;
      let j = i + 1;
      let unescaped = "";
      let closed = false;
      while (j < formula.length) {
        if (formula[j] === "'") {
          if (formula[j + 1] === "'") {
            unescaped += "'";
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        unescaped += formula[j]!;
        j += 1;
      }
      const bangIdx = closed ? skipInlineWs(formula, j) : -1;
      if (closed && formula[bangIdx] === "!") {
        // External workbook refs (`'[Book.xlsx]Sheet1'!` or `'C:\[Book.xlsx]A:B'!`)
        // always contain `[` or `]` (which `isValidSheetName` forbids locally).
        if (unescaped.includes("[") || unescaped.includes("]")) {
          out += formula.slice(start, bangIdx + 1);
          i = bangIdx + 1;
          continue;
        }
        const colonIdx = unescaped.indexOf(":");
        if (colonIdx >= 0) {
          const left = unescaped.slice(0, colonIdx);
          const right = unescaped.slice(colonIdx + 1);
          const newLeft = renamed(left);
          const newRight = renamed(right);
          if (newLeft !== undefined || newRight !== undefined) {
            const nextLeft = newLeft ?? left;
            const nextRight = newRight ?? right;
            if (needsSheetNameQuoting(nextLeft) || needsSheetNameQuoting(nextRight)) {
              out += `'${escapeQuotedSheetName(nextLeft)}:${escapeQuotedSheetName(nextRight)}'!`;
            } else {
              out += `${nextLeft}:${nextRight}!`;
            }
          } else {
            out += formula.slice(start, bangIdx + 1);
          }
        } else {
          const newName = renamed(unescaped);
          out +=
            newName === undefined
              ? formula.slice(start, bangIdx + 1)
              : `${formatSheetPrefix(newName)}!`;
        }
        i = bangIdx + 1;
        continue;
      }
      // Scanning again from a later quote inside this one would make a
      // quote-heavy formula take quadratic time: a quote that never closes
      // holds the rest of the text, and a closed one not followed by `!`
      // is copied whole.
      if (!closed) {
        out += formula.slice(start);
        break;
      }
      out += formula.slice(start, j);
      i = j;
      continue;
    }

    // 3. Unquoted external workbook sheet prefix (`[Book.xlsx]Other:Hiring!`) — copy verbatim.
    const prev = i > 0 ? formula[i - 1]! : "";
    if (prev === "]" && isUnquotedSheetIdentChar(ch)) {
      let j = i;
      while (j < formula.length && isUnquotedSheetIdentChar(formula[j]!)) {
        j += 1;
      }
      if (formula[j] === "!") {
        out += formula.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      if (
        formula[j] === ":" &&
        j + 1 < formula.length &&
        isUnquotedSheetIdentChar(formula[j + 1]!)
      ) {
        let k = j + 1;
        while (k < formula.length && isUnquotedSheetIdentChar(formula[k]!)) {
          k += 1;
        }
        if (formula[k] === "!") {
          out += formula.slice(i, k + 1);
          i = k + 1;
          continue;
        }
      }
      out += formula.slice(i, j);
      i = j;
      continue;
    }

    // 4. Unquoted sheet reference (`OldName!` or `OldName:Other!` / `Other:OldName!`).
    const atBoundary =
      i === 0 ||
      (!isUnquotedSheetIdentChar(prev) &&
        prev !== "'" &&
        prev !== "]" &&
        prev !== "!" &&
        prev !== "$");
    if (atBoundary && isUnquotedSheetIdentChar(ch)) {
      let j = i;
      while (j < formula.length && isUnquotedSheetIdentChar(formula[j]!)) {
        j += 1;
      }
      const ident1 = formula.slice(i, j);
      const bang1 = skipInlineWs(formula, j);
      if (formula[bang1] === "!") {
        const newName = renamed(ident1);
        out +=
          newName === undefined ? formula.slice(i, bang1 + 1) : `${formatSheetPrefix(newName)}!`;
        i = bang1 + 1;
        continue;
      }
      const canBeUnquotedSheet =
        !/^[0-9]/.test(ident1) && !a1RefLikePattern.test(ident1) && !r1c1LikePattern.test(ident1);
      if (
        canBeUnquotedSheet &&
        formula[j] === ":" &&
        j + 1 < formula.length &&
        isUnquotedSheetIdentChar(formula[j + 1]!)
      ) {
        let k = j + 1;
        while (k < formula.length && isUnquotedSheetIdentChar(formula[k]!)) {
          k += 1;
        }
        const ident2 = formula.slice(j + 1, k);
        const bang2 = skipInlineWs(formula, k);
        if (formula[bang2] === "!") {
          const new1 = renamed(ident1);
          const new2 = renamed(ident2);
          if (new1 !== undefined || new2 !== undefined) {
            const nextLeft = new1 ?? ident1;
            const nextRight = new2 ?? ident2;
            if (needsSheetNameQuoting(nextLeft) || needsSheetNameQuoting(nextRight)) {
              out += `'${escapeQuotedSheetName(nextLeft)}:${escapeQuotedSheetName(nextRight)}'!`;
            } else {
              out += `${nextLeft}:${nextRight}!`;
            }
          } else {
            out += formula.slice(i, bang2 + 1);
          }
          i = bang2 + 1;
          continue;
        }
      }
      out += ident1;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
};

const plainSignedNumberPattern =
  /^[+-](?:(?:0|[1-9][0-9]*)(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** Whether a cell's typed text is a formula, as Studio Sheets reads it. */
export const isFormulaInput = (input: string): boolean => {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith("=")) {
    return true;
  }
  if (trimmed.startsWith("+") || trimmed.startsWith("-")) {
    return !(plainSignedNumberPattern.test(trimmed) && Number.isFinite(Number(trimmed)));
  }
  return false;
};

const skipInlineWs = (formula: string, pos: number): number => {
  let p = pos;
  while (p < formula.length && (formula[p] === " " || formula[p] === "\t")) {
    p += 1;
  }
  return p;
};

const consumeSheetTargetRef = (formula: string, startAfterBang: number): number => {
  const len = formula.length;
  const start = skipInlineWs(formula, startAfterBang);
  const readToken = (pos: number): number => {
    let p = pos;
    if (p < len && formula[p] === "$") {
      p += 1;
    }
    if (p >= len) {
      return pos;
    }
    if (/[A-Za-z_]/.test(formula[p]!)) {
      while (p < len && /[A-Za-z0-9_.$]/.test(formula[p]!)) {
        p += 1;
      }
      return p;
    }
    if (/[0-9]/.test(formula[p]!)) {
      while (p < len && /[0-9]/.test(formula[p]!)) {
        p += 1;
      }
      return p;
    }
    return pos;
  };

  let end = readToken(start);
  if (end === start) {
    return startAfterBang;
  }
  if (end < len && formula[end] === ":") {
    const secondEnd = readToken(end + 1);
    if (secondEnd > end + 1) {
      end = secondEnd;
    }
  }
  return end;
};

/**
 * Permanently rewrites every reference to a deleted worksheet inside a formula
 * (e.g. `Sheet2!A1`, `'Sheet 2'!$A$1:$B$5`, `Sheet1:Sheet2!A1`) to `#REF!` so
 * recreating a worksheet with the same name can never silently rebind stale
 * formulas to the new sheet.
 */
export const invalidateDeletedSheetReferencesInFormula = (
  formula: string,
  deletedName: string,
): string => {
  if (deletedName.length === 0 || formula.length === 0) {
    return formula;
  }
  const deletedLower = deletedName.toLowerCase();
  let out = "";
  let i = 0;

  while (i < formula.length) {
    const ch = formula[i]!;

    // 1. Skip double-quoted string literals (`"..."`, with `""` escapes).
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < formula.length) {
        if (formula[i] === '"') {
          if (formula[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += formula.slice(start, i);
      continue;
    }

    // 2. Single-quoted sheet reference (`'Sheet Name'!Ref` or `'Sheet 1:Sheet 3'!Ref`).
    if (ch === "'") {
      const start = i;
      let j = i + 1;
      let unescaped = "";
      let closed = false;
      while (j < formula.length) {
        if (formula[j] === "'") {
          if (formula[j + 1] === "'") {
            unescaped += "'";
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        unescaped += formula[j]!;
        j += 1;
      }
      const bangIdx = closed ? skipInlineWs(formula, j) : -1;
      if (closed && formula[bangIdx] === "!") {
        if (unescaped.includes("[") || unescaped.includes("]")) {
          out += formula.slice(start, bangIdx + 1);
          i = bangIdx + 1;
          continue;
        }
        const colonIdx = unescaped.indexOf(":");
        const matchesDeleted =
          colonIdx >= 0
            ? unescaped.slice(0, colonIdx).toLowerCase() === deletedLower ||
              unescaped.slice(colonIdx + 1).toLowerCase() === deletedLower
            : unescaped.toLowerCase() === deletedLower;
        if (matchesDeleted) {
          out += "#REF!";
          i = consumeSheetTargetRef(formula, bangIdx + 1);
          continue;
        }
        out += formula.slice(start, bangIdx + 1);
        i = bangIdx + 1;
        continue;
      }
      // As in renameSheetsInFormula: never scan a quote's text twice.
      if (!closed) {
        out += formula.slice(start);
        break;
      }
      out += formula.slice(start, j);
      i = j;
      continue;
    }

    // 3. Unquoted external workbook sheet prefix (`[Book.xlsx]Sheet2!`) — copy verbatim.
    const prev = i > 0 ? formula[i - 1]! : "";
    if (prev === "]" && isUnquotedSheetIdentChar(ch)) {
      let j = i;
      while (j < formula.length && isUnquotedSheetIdentChar(formula[j]!)) {
        j += 1;
      }
      if (formula[j] === "!") {
        out += formula.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      if (
        formula[j] === ":" &&
        j + 1 < formula.length &&
        isUnquotedSheetIdentChar(formula[j + 1]!)
      ) {
        let k = j + 1;
        while (k < formula.length && isUnquotedSheetIdentChar(formula[k]!)) {
          k += 1;
        }
        if (formula[k] === "!") {
          out += formula.slice(i, k + 1);
          i = k + 1;
          continue;
        }
      }
      out += formula.slice(i, j);
      i = j;
      continue;
    }

    // 4. Unquoted sheet reference (`Sheet2!Ref` or `Sheet1:Sheet2!Ref`).
    const atBoundary =
      i === 0 ||
      (!isUnquotedSheetIdentChar(prev) &&
        prev !== "'" &&
        prev !== "]" &&
        prev !== "!" &&
        prev !== "$");
    if (atBoundary && isUnquotedSheetIdentChar(ch)) {
      let j = i;
      while (j < formula.length && isUnquotedSheetIdentChar(formula[j]!)) {
        j += 1;
      }
      const ident1 = formula.slice(i, j);
      const bang1 = skipInlineWs(formula, j);
      if (formula[bang1] === "!") {
        if (ident1.toLowerCase() === deletedLower) {
          out += "#REF!";
          i = consumeSheetTargetRef(formula, bang1 + 1);
          continue;
        }
        out += formula.slice(i, bang1 + 1);
        i = bang1 + 1;
        continue;
      }
      const canBeUnquotedSheet =
        !/^[0-9]/.test(ident1) && !a1RefLikePattern.test(ident1) && !r1c1LikePattern.test(ident1);
      if (
        canBeUnquotedSheet &&
        formula[j] === ":" &&
        j + 1 < formula.length &&
        isUnquotedSheetIdentChar(formula[j + 1]!)
      ) {
        let k = j + 1;
        while (k < formula.length && isUnquotedSheetIdentChar(formula[k]!)) {
          k += 1;
        }
        const ident2 = formula.slice(j + 1, k);
        const bang2 = skipInlineWs(formula, k);
        if (formula[bang2] === "!") {
          if (ident1.toLowerCase() === deletedLower || ident2.toLowerCase() === deletedLower) {
            out += "#REF!";
            i = consumeSheetTargetRef(formula, bang2 + 1);
            continue;
          }
          out += formula.slice(i, bang2 + 1);
          i = bang2 + 1;
          continue;
        }
      }
      out += ident1;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
};

const invalidateDeletedSheetInWorkbook = (
  sheets: ReadonlyArray<RenameableSheet>,
  namedRanges: Array<StudioSheetNamedRange>,
  deletedName: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } => {
  const cellUpdates: Array<{
    readonly sheet: RenameableSheet;
    readonly addr: string;
    readonly input: string;
  }> = [];
  for (const sheet of sheets) {
    for (const [addr, cell] of Object.entries(sheet.cells)) {
      if (!isFormulaInput(cell.input)) {
        continue;
      }
      const rewritten = invalidateDeletedSheetReferencesInFormula(cell.input, deletedName);
      if (rewritten !== cell.input) {
        if (rewritten.length > studioMaxSheetFormulaLength) {
          return {
            ok: false,
            message: `Deleting sheet "${deletedName}" caused formula in ${sheet.name}!${addr} to exceed ${studioMaxSheetFormulaLength} characters.`,
          };
        }
        cellUpdates.push({ sheet, addr, input: rewritten });
      }
    }
  }
  for (const upd of cellUpdates) {
    const prev = upd.sheet.cells[upd.addr]!;
    upd.sheet.cells[upd.addr] = {
      input: upd.input,
      ...(prev.numberFormat !== undefined ? { numberFormat: prev.numberFormat } : {}),
      ...(prev.style !== undefined ? { style: prev.style } : {}),
    };
  }
  // Drop surviving named ranges whose formula referenced the deleted sheet
  // (IronCalc rejects `#REF!` in `newDefinedName`, and leaving the old name
  // would silently rebind if a new sheet with the same name is created later).
  for (let i = namedRanges.length - 1; i >= 0; i -= 1) {
    const nr = namedRanges[i]!;
    if (invalidateDeletedSheetReferencesInFormula(nr.formula, deletedName) !== nr.formula) {
      namedRanges.splice(i, 1);
    }
  }
  return { ok: true };
};

interface RenameableSheet {
  name: string;
  cells: Record<string, StudioSheetCell>;
}

const normalizeSheetRenameInWorkbook = (
  sheets: ReadonlyArray<RenameableSheet>,
  namedRanges: Array<StudioSheetNamedRange>,
  oldName: string,
  newName: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } => {
  if (oldName === newName) {
    return { ok: true };
  }
  const cellUpdates: Array<{
    readonly sheet: RenameableSheet;
    readonly addr: string;
    readonly input: string;
  }> = [];
  for (const sheet of sheets) {
    for (const [addr, cell] of Object.entries(sheet.cells)) {
      if (!isFormulaInput(cell.input)) {
        continue;
      }
      const rewritten = rewriteSheetReferencesInFormula(cell.input, oldName, newName);
      if (rewritten !== cell.input) {
        if (rewritten.length > studioMaxSheetFormulaLength) {
          return {
            ok: false,
            message: `Renaming sheet "${oldName}" to "${newName}" caused formula in ${sheet.name}!${addr} to exceed ${studioMaxSheetFormulaLength} characters.`,
          };
        }
        cellUpdates.push({ sheet, addr, input: rewritten });
      }
    }
  }
  const nrUpdates: Array<{ readonly index: number; readonly formula: string }> = [];
  for (let i = 0; i < namedRanges.length; i += 1) {
    const nr = namedRanges[i]!;
    const rewritten = rewriteSheetReferencesInFormula(nr.formula, oldName, newName);
    if (rewritten !== nr.formula) {
      if (rewritten.length > studioMaxSheetFormulaLength) {
        return {
          ok: false,
          message: `Renaming sheet "${oldName}" to "${newName}" caused named range "${nr.name}" formula to exceed ${studioMaxSheetFormulaLength} characters.`,
        };
      }
      nrUpdates.push({ index: i, formula: rewritten });
    }
  }
  for (const upd of cellUpdates) {
    const prev = upd.sheet.cells[upd.addr]!;
    upd.sheet.cells[upd.addr] = {
      input: upd.input,
      ...(prev.numberFormat !== undefined ? { numberFormat: prev.numberFormat } : {}),
      ...(prev.style !== undefined ? { style: prev.style } : {}),
    };
  }
  for (const upd of nrUpdates) {
    const prev = namedRanges[upd.index]!;
    namedRanges[upd.index] = { ...prev, formula: upd.formula };
  }
  return { ok: true };
};

export const applyStudioSheetPatchOps = (
  base: StudioSheetsWorkbook,
  rawOps: unknown,
): StudioSheetPatchApplyResult => {
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return fail("invalid_payload", "sheetOps must be a non-empty array.");
  }
  if (rawOps.length > studioMaxSheetPatchOps) {
    return fail(
      "limit_exceeded",
      `sheetOps exceeds maximum of ${studioMaxSheetPatchOps} operations.`,
    );
  }

  interface MutableSheet {
    readonly sheetId: string;
    name: string;
    frozenRows?: number;
    frozenCols?: number;
    columnWidths?: Record<string, number>;
    rowHeights?: Record<string, number>;
    cells: Record<string, StudioSheetCell>;
  }

  const sheets: Array<MutableSheet> = base.sheets.map((s) => ({
    sheetId: s.sheetId,
    name: s.name,
    ...(s.frozenRows !== undefined ? { frozenRows: s.frozenRows } : {}),
    ...(s.frozenCols !== undefined ? { frozenCols: s.frozenCols } : {}),
    ...(s.columnWidths !== undefined ? { columnWidths: { ...s.columnWidths } } : {}),
    ...(s.rowHeights !== undefined ? { rowHeights: { ...s.rowHeights } } : {}),
    cells: { ...s.cells },
  }));

  const namedRanges: Array<StudioSheetNamedRange> = [...(base.namedRanges ?? [])];
  let charts: Array<StudioSheetChartBinding> = [...base.charts];
  const removedChartIds = new Set<string>();
  const cellDeltas: Array<StudioSheetCellDelta> = [];
  let structuralChange = false;
  let totalCellCount = sheets.reduce((acc, s) => acc + Object.keys(s.cells).length, 0);

  const findSheetIndex = (sheetId: unknown): number =>
    typeof sheetId === "string" ? sheets.findIndex((s) => s.sheetId === sheetId) : -1;

  for (let opIdx = 0; opIdx < rawOps.length; opIdx += 1) {
    const op: unknown = rawOps[opIdx];
    const opPath = `sheetOps[${opIdx}]`;
    if (!isPlainSheetRecord(op) || typeof op.op !== "string") {
      return fail("invalid_payload", `${opPath} must be an object with an op field.`);
    }
    const issues: Array<StudioSheetsValidationIssue> = [];
    const push = (p: string, code: StudioSheetsValidationIssueCode, message: string) => {
      issues.push({ path: p, code, message });
    };
    if (!checkObjectKeys(op, null, opPath, push)) {
      const first = issues[0]!;
      return fail(first.code, first.message);
    }

    switch (op.op) {
      case "set_cell": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        const parsedRef = typeof op.cell === "string" ? parseA1Ref(op.cell) : null;
        if (parsedRef === null) {
          return fail("invalid_payload", `${opPath}: invalid cell reference "${String(op.cell)}".`);
        }
        const sheet = sheets[sIdx]!;
        const existing = sheet.cells[parsedRef.canonical];
        const patchObj: Record<string, unknown> = {};
        if ("input" in op) patchObj.input = op.input;
        if ("numberFormat" in op) patchObj.numberFormat = op.numberFormat;
        if ("style" in op) patchObj.style = op.style;
        const applied = applySingleCellPatch(existing, patchObj, opPath);
        if (!applied.ok) {
          return fail(applied.code, applied.message);
        }
        if (applied.next === null) {
          if (existing !== undefined) {
            delete sheet.cells[parsedRef.canonical];
            totalCellCount -= 1;
          }
          cellDeltas.push({
            sheetIndex: sIdx,
            row: parsedRef.row,
            col: parsedRef.col,
            input: "",
            cleared: true,
            numberFormat: null,
            style: null,
          });
        } else {
          if (existing === undefined) {
            totalCellCount += 1;
            if (totalCellCount > studioMaxSheetCells) {
              return fail(
                "limit_exceeded",
                `Workbook exceeds maximum of ${studioMaxSheetCells} cells.`,
              );
            }
          }
          sheet.cells[parsedRef.canonical] = applied.next;
          if ("style" in op && (op.style === null || existing?.style !== undefined)) {
            structuralChange = true;
          }
          cellDeltas.push({
            sheetIndex: sIdx,
            row: parsedRef.row,
            col: parsedRef.col,
            input: applied.next.input,
            cleared: false,
            ...(applied.next.numberFormat !== undefined
              ? { numberFormat: applied.next.numberFormat }
              : "numberFormat" in op
                ? { numberFormat: null }
                : {}),
            ...(applied.next.style !== undefined ? { style: applied.next.style } : {}),
          });
        }
        break;
      }

      case "set_cells": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        if (!isPlainSheetRecord(op.cells)) {
          return fail("invalid_payload", `${opPath}.cells must be an object.`);
        }
        if (!checkObjectKeys(op.cells, null, `${opPath}.cells`, push)) {
          const first = issues[0]!;
          return fail(first.code, first.message);
        }
        const sheet = sheets[sIdx]!;
        for (const [rawAddr, rawCellPatch] of Object.entries(op.cells)) {
          const parsedRef = parseA1Ref(rawAddr);
          if (parsedRef === null) {
            return fail(
              "invalid_payload",
              `${opPath}.cells.${rawAddr}: invalid or out-of-bounds cell reference.`,
            );
          }
          const existing = sheet.cells[parsedRef.canonical];
          const applied = applySingleCellPatch(
            existing,
            rawCellPatch,
            `${opPath}.cells.${rawAddr}`,
          );
          if (!applied.ok) {
            return fail(applied.code, applied.message);
          }
          if (applied.next === null) {
            if (existing !== undefined) {
              delete sheet.cells[parsedRef.canonical];
              totalCellCount -= 1;
            }
            cellDeltas.push({
              sheetIndex: sIdx,
              row: parsedRef.row,
              col: parsedRef.col,
              input: "",
              cleared: true,
              numberFormat: null,
              style: null,
            });
          } else {
            if (existing === undefined) {
              totalCellCount += 1;
              if (totalCellCount > studioMaxSheetCells) {
                return fail(
                  "limit_exceeded",
                  `Workbook exceeds maximum of ${studioMaxSheetCells} cells.`,
                );
              }
            }
            sheet.cells[parsedRef.canonical] = applied.next;
            if (
              isPlainSheetRecord(rawCellPatch) &&
              "style" in rawCellPatch &&
              (rawCellPatch.style === null || existing?.style !== undefined)
            ) {
              structuralChange = true;
            }
            cellDeltas.push({
              sheetIndex: sIdx,
              row: parsedRef.row,
              col: parsedRef.col,
              input: applied.next.input,
              cleared: false,
              ...(applied.next.numberFormat !== undefined
                ? { numberFormat: applied.next.numberFormat }
                : isPlainSheetRecord(rawCellPatch) && "numberFormat" in rawCellPatch
                  ? { numberFormat: null }
                  : {}),
              ...(applied.next.style !== undefined ? { style: applied.next.style } : {}),
            });
          }
        }
        break;
      }

      case "add_sheet": {
        if (sheets.length + 1 > studioMaxSheets) {
          return fail("limit_exceeded", `Workbook exceeds maximum of ${studioMaxSheets} sheets.`);
        }
        if (!isValidSheetName(op.name)) {
          return fail("invalid_payload", `${opPath}.name "${String(op.name)}" is invalid.`);
        }
        const newSheetName = op.name;
        if (sheets.some((s) => s.name.toLowerCase() === newSheetName.toLowerCase())) {
          return fail("invalid_payload", `${opPath}.name: duplicate sheet name "${newSheetName}".`);
        }
        const existingIds = new Set(sheets.map((s) => s.sheetId));
        let sheetId: string;
        if (op.sheetId !== undefined) {
          if (!isSafeSheetId(op.sheetId)) {
            return fail("invalid_payload", `${opPath}.sheetId is invalid.`);
          }
          if (existingIds.has(op.sheetId)) {
            return fail("invalid_payload", `${opPath}.sheetId "${op.sheetId}" already exists.`);
          }
          sheetId = op.sheetId;
        } else {
          sheetId = generateUniqueSheetId(existingIds);
        }

        const newCells: Record<string, StudioSheetCell> = {};
        if (op.cells !== undefined) {
          if (!isPlainSheetRecord(op.cells)) {
            return fail("invalid_payload", `${opPath}.cells must be an object.`);
          }
          if (!checkObjectKeys(op.cells, null, `${opPath}.cells`, push)) {
            const first = issues[0]!;
            return fail(first.code, first.message);
          }
          for (const [rawAddr, rawCell] of Object.entries(op.cells)) {
            const parsedRef = parseA1Ref(rawAddr);
            if (parsedRef === null) {
              return fail("invalid_payload", `${opPath}.cells.${rawAddr}: invalid cell reference.`);
            }
            const validated = validateSheetCell(rawCell, `${opPath}.cells.${rawAddr}`, push);
            if (issues.length > 0 || validated === null) {
              const first = issues[0];
              return fail(first?.code ?? "invalid_payload", first?.message ?? "Invalid cell.");
            }
            totalCellCount += 1;
            if (totalCellCount > studioMaxSheetCells) {
              return fail(
                "limit_exceeded",
                `Workbook exceeds maximum of ${studioMaxSheetCells} cells.`,
              );
            }
            newCells[parsedRef.canonical] = validated;
          }
        }

        let frozenRows: number | undefined;
        if (op.frozenRows !== undefined) {
          if (
            typeof op.frozenRows !== "number" ||
            !Number.isInteger(op.frozenRows) ||
            op.frozenRows < 0 ||
            op.frozenRows > studioMaxSheetFrozenRows
          ) {
            return fail("invalid_payload", `${opPath}.frozenRows is out of bounds.`);
          }
          frozenRows = op.frozenRows;
        }
        let frozenCols: number | undefined;
        if (op.frozenCols !== undefined) {
          if (
            typeof op.frozenCols !== "number" ||
            !Number.isInteger(op.frozenCols) ||
            op.frozenCols < 0 ||
            op.frozenCols > studioMaxSheetFrozenCols
          ) {
            return fail("invalid_payload", `${opPath}.frozenCols is out of bounds.`);
          }
          frozenCols = op.frozenCols;
        }

        const targetIndex =
          typeof op.index === "number" && Number.isInteger(op.index) && op.index >= 0
            ? Math.min(op.index, sheets.length)
            : sheets.length;
        sheets.splice(targetIndex, 0, {
          sheetId,
          name: op.name,
          ...(frozenRows !== undefined ? { frozenRows } : {}),
          ...(frozenCols !== undefined ? { frozenCols } : {}),
          cells: newCells,
        });
        structuralChange = true;
        break;
      }

      case "rename_sheet": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        if (!isValidSheetName(op.name)) {
          return fail("invalid_payload", `${opPath}.name "${String(op.name)}" is invalid.`);
        }
        const oldName = sheets[sIdx]!.name;
        const renamedTo = op.name;
        const conflict = sheets.some(
          (s, idx) => idx !== sIdx && s.name.toLowerCase() === renamedTo.toLowerCase(),
        );
        if (conflict) {
          return fail("invalid_payload", `${opPath}.name: duplicate sheet name "${renamedTo}".`);
        }
        const rewritten = normalizeSheetRenameInWorkbook(sheets, namedRanges, oldName, renamedTo);
        if (!rewritten.ok) {
          return fail("limit_exceeded", rewritten.message);
        }
        sheets[sIdx]!.name = renamedTo;
        structuralChange = true;
        break;
      }

      case "delete_sheet": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        if (sheets.length <= 1) {
          return fail("invalid_payload", "Cannot delete the last remaining sheet in a workbook.");
        }
        const [removed] = sheets.splice(sIdx, 1);
        totalCellCount -= Object.keys(removed!.cells).length;
        charts = charts.filter((c) => {
          if (c.sheetId === removed!.sheetId) {
            removedChartIds.add(c.id);
            return false;
          }
          return true;
        });
        for (let i = namedRanges.length - 1; i >= 0; i -= 1) {
          if (namedRanges[i]!.scopeSheetId === removed!.sheetId) {
            namedRanges.splice(i, 1);
          }
        }
        const invalidated = invalidateDeletedSheetInWorkbook(sheets, namedRanges, removed!.name);
        if (!invalidated.ok) {
          return fail("limit_exceeded", invalidated.message);
        }
        structuralChange = true;
        break;
      }

      case "reorder_sheets": {
        if (!Array.isArray(op.sheetIds) || op.sheetIds.length !== sheets.length) {
          return fail(
            "invalid_payload",
            `${opPath}.sheetIds must list every existing sheetId exactly once.`,
          );
        }
        const byId = new Map<string, MutableSheet>(sheets.map((s) => [s.sheetId, s]));
        const seen = new Set<string>();
        const nextOrder: Array<MutableSheet> = [];
        for (const id of op.sheetIds) {
          if (typeof id !== "string" || seen.has(id) || !byId.has(id)) {
            return fail("invalid_payload", `${opPath}.sheetIds contains invalid or duplicate id.`);
          }
          seen.add(id);
          nextOrder.push(byId.get(id)!);
        }
        sheets.splice(0, sheets.length, ...nextOrder);
        structuralChange = true;
        break;
      }

      case "set_freeze": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        const sheet = sheets[sIdx]!;
        if (op.frozenRows !== undefined) {
          if (
            typeof op.frozenRows !== "number" ||
            !Number.isInteger(op.frozenRows) ||
            op.frozenRows < 0
          ) {
            return fail("invalid_payload", `${opPath}.frozenRows must be a non-negative integer.`);
          }
          if (op.frozenRows > studioMaxSheetFrozenRows) {
            return fail(
              "limit_exceeded",
              `${opPath}.frozenRows exceeds maximum of ${studioMaxSheetFrozenRows}.`,
            );
          }
          sheet.frozenRows = op.frozenRows;
        }
        if (op.frozenCols !== undefined) {
          if (
            typeof op.frozenCols !== "number" ||
            !Number.isInteger(op.frozenCols) ||
            op.frozenCols < 0
          ) {
            return fail("invalid_payload", `${opPath}.frozenCols must be a non-negative integer.`);
          }
          if (op.frozenCols > studioMaxSheetFrozenCols) {
            return fail(
              "limit_exceeded",
              `${opPath}.frozenCols exceeds maximum of ${studioMaxSheetFrozenCols}.`,
            );
          }
          sheet.frozenCols = op.frozenCols;
        }
        structuralChange = true;
        break;
      }

      case "set_column_width": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        const normKey =
          typeof op.column === "string" || typeof op.column === "number"
            ? normalizeColumnWidthKey(op.column)
            : null;
        if (normKey === null) {
          return fail("invalid_payload", `${opPath}.column is invalid.`);
        }
        const sheet = sheets[sIdx]!;
        if (op.width === null) {
          if (sheet.columnWidths !== undefined) {
            delete sheet.columnWidths[normKey];
            if (Object.keys(sheet.columnWidths).length === 0) {
              delete sheet.columnWidths;
            }
          }
        } else if (
          typeof op.width !== "number" ||
          !Number.isFinite(op.width) ||
          op.width < studioMinSheetColumnWidth ||
          op.width > studioMaxSheetColumnWidth
        ) {
          return fail(
            "invalid_payload",
            `${opPath}.width must be between ${studioMinSheetColumnWidth} and ${studioMaxSheetColumnWidth}.`,
          );
        } else {
          sheet.columnWidths = {
            ...sheet.columnWidths,
            [normKey]: Math.round(op.width * 100) / 100,
          };
        }
        structuralChange = true;
        break;
      }

      case "set_row_height": {
        const sIdx = findSheetIndex(op.sheetId);
        if (sIdx < 0) {
          return fail("invalid_payload", `${opPath}: unknown sheetId "${String(op.sheetId)}".`);
        }
        if (
          typeof op.row !== "number" ||
          !Number.isInteger(op.row) ||
          op.row < 1 ||
          op.row > studioMaxSheetRows
        ) {
          return fail("invalid_payload", `${opPath}.row is out of bounds.`);
        }
        const sheet = sheets[sIdx]!;
        const rowKey = String(op.row);
        if (op.height === null) {
          if (sheet.rowHeights !== undefined) {
            delete sheet.rowHeights[rowKey];
            if (Object.keys(sheet.rowHeights).length === 0) {
              delete sheet.rowHeights;
            }
          }
        } else if (
          typeof op.height !== "number" ||
          !Number.isFinite(op.height) ||
          op.height < studioMinSheetRowHeight ||
          op.height > studioMaxSheetRowHeight
        ) {
          return fail(
            "invalid_payload",
            `${opPath}.height must be between ${studioMinSheetRowHeight} and ${studioMaxSheetRowHeight}.`,
          );
        } else {
          sheet.rowHeights = {
            ...sheet.rowHeights,
            [rowKey]: Math.round(op.height * 100) / 100,
          };
        }
        structuralChange = true;
        break;
      }

      case "set_named_range": {
        if (!isValidNamedRangeName(op.name)) {
          return fail("invalid_payload", `${opPath}.name "${String(op.name)}" is invalid.`);
        }
        const rangeName = op.name;
        if (
          typeof op.formula !== "string" ||
          !op.formula.isWellFormed() ||
          hasControlChars(op.formula) ||
          op.formula.trim().length === 0 ||
          op.formula.length > studioMaxSheetFormulaLength
        ) {
          return fail("invalid_payload", `${opPath}.formula is invalid.`);
        }
        let scopeSheetId: string | undefined;
        if (op.scopeSheetId !== undefined) {
          if (typeof op.scopeSheetId !== "string" || findSheetIndex(op.scopeSheetId) < 0) {
            return fail(
              "invalid_payload",
              `${opPath}.scopeSheetId "${typeof op.scopeSheetId === "string" ? op.scopeSheetId : typeof op.scopeSheetId}" not found.`,
            );
          }
          scopeSheetId = op.scopeSheetId;
        }
        const existingIdx = namedRanges.findIndex(
          (nr) =>
            nr.name.toLowerCase() === rangeName.toLowerCase() && nr.scopeSheetId === scopeSheetId,
        );
        const entry: StudioSheetNamedRange = {
          name: rangeName,
          formula: op.formula,
          ...(scopeSheetId !== undefined ? { scopeSheetId } : {}),
        };
        if (existingIdx >= 0) {
          namedRanges[existingIdx] = entry;
        } else {
          if (namedRanges.length + 1 > studioMaxSheetNamedRanges) {
            return fail(
              "limit_exceeded",
              `Workbook exceeds maximum of ${studioMaxSheetNamedRanges} named ranges.`,
            );
          }
          namedRanges.push(entry);
        }
        structuralChange = true;
        break;
      }

      case "remove_named_range": {
        if (typeof op.name !== "string") {
          return fail("invalid_payload", `${opPath}.name must be a string.`);
        }
        const targetNameLower = op.name.toLowerCase();
        const targetScopeSheetId =
          typeof op.scopeSheetId === "string" ? op.scopeSheetId : undefined;
        const idx = namedRanges.findIndex(
          (nr) =>
            nr.name.toLowerCase() === targetNameLower && nr.scopeSheetId === targetScopeSheetId,
        );
        if (idx >= 0) {
          namedRanges.splice(idx, 1);
          structuralChange = true;
        }
        break;
      }

      case "upsert_sheet_chart": {
        const validSheetIds = new Set(sheets.map((s) => s.sheetId));
        const binding = validateChartBinding(op.chart, `${opPath}.chart`, validSheetIds, push);
        if (issues.length > 0 || binding === null) {
          const first = issues[0];
          return fail(first?.code ?? "invalid_payload", first?.message ?? "Invalid chart binding.");
        }
        const existingIdx = charts.findIndex((c) => c.id === binding.id);
        if (existingIdx >= 0) {
          charts[existingIdx] = binding;
        } else {
          if (charts.length + 1 > studioMaxSheetCharts) {
            return fail(
              "limit_exceeded",
              `Workbook exceeds maximum of ${studioMaxSheetCharts} charts.`,
            );
          }
          charts.push(binding);
        }
        removedChartIds.delete(binding.id);
        break;
      }

      case "remove_sheet_chart": {
        if (typeof op.chartId !== "string" || op.chartId.length === 0) {
          return fail("invalid_payload", `${opPath}.chartId must be a non-empty string.`);
        }
        const idx = charts.findIndex((c) => c.id === op.chartId);
        if (idx >= 0) {
          charts.splice(idx, 1);
          removedChartIds.add(op.chartId);
        }
        break;
      }

      default:
        return fail("invalid_payload", `${opPath}: unsupported sheet op "${op.op}".`);
    }
  }

  const nextSheets: Array<StudioSheetDefinition> = sheets.map((s, index) => ({
    sheetId: s.sheetId,
    name: s.name,
    index,
    ...(s.frozenRows !== undefined ? { frozenRows: s.frozenRows } : {}),
    ...(s.frozenCols !== undefined ? { frozenCols: s.frozenCols } : {}),
    ...(s.columnWidths !== undefined ? { columnWidths: s.columnWidths } : {}),
    ...(s.rowHeights !== undefined ? { rowHeights: s.rowHeights } : {}),
    cells: s.cells,
  }));

  const nextWorkbook: StudioSheetsWorkbook = {
    schemaVersion: base.schemaVersion,
    sheets: nextSheets,
    ...(namedRanges.length > 0 ? { namedRanges } : {}),
    charts,
    // Keep snapshot only when no structural change happened and no cells changed;
    // the caller/handler supplies base snapshot separately for fast delta recalc.
    ...(!structuralChange && cellDeltas.length === 0 && base.ironCalcSnapshotBase64 !== undefined
      ? { ironCalcSnapshotBase64: base.ironCalcSnapshotBase64 }
      : {}),
  };

  return {
    ok: true,
    workbook: nextWorkbook,
    removedChartIds: [...removedChartIds],
    structuralChange,
    cellDeltas,
  };
};
