/**
 * Sheet references in Studio Sheets formulas and named range expressions:
 * one scanner that renames sheets and turns references to deleted sheets
 * into `#REF!`, both in one pass. `studioSheetsPatch.ts` re-exports what
 * callers outside this package need.
 */

/** What a reference to a deleted sheet reads as. */
export const deletedSheetRef = "#REF!";

/** What becomes of a sheet reference: a new name, or `#REF!`. */
export type SheetReferenceChange =
  { readonly kind: "rename"; readonly name: string } | { readonly kind: "delete" };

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

const formatSheetRangePrefix = (left: string, right: string): string =>
  needsSheetNameQuoting(left) || needsSheetNameQuoting(right)
    ? `'${escapeQuotedSheetName(left)}:${escapeQuotedSheetName(right)}'`
    : `${left}:${right}`;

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

const skipInlineWs = (formula: string, pos: number): number => {
  let p = pos;
  while (p < formula.length && (formula[p] === " " || formula[p] === "\t")) {
    p += 1;
  }
  return p;
};

/** Where the cell or range after a deleted sheet's `!` ends, so `#REF!` replaces it too. */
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
 * `formula` with each sheet reference (`Name!A1`, `'Name'!A1`, and 3D
 * ranges like `Name:Other!A1` or `'Name:Other'!A1`) changed as `change`
 * says for its sheet name (`undefined` keeps the name): renamed, or, with
 * the cell or range it points at, replaced by `#REF!`. A 3D range with
 * either end deleted becomes `#REF!`. Double-quoted string literals,
 * external workbook references, and other identifiers are left alone.
 * Time is linear in the formula's length, whatever text it holds.
 */
export const changeSheetReferencesInFormula = (
  formula: string,
  change: (name: string) => SheetReferenceChange | undefined,
): string => {
  if (formula.length === 0) {
    return formula;
  }
  let out = "";
  let i = 0;

  /**
   * Writes the reference whose sheet prefix (`'A'!`, `A:B!`, ...) runs from
   * `start` to the `!` at `bang`, and returns where scanning resumes.
   */
  const writeReference = (
    start: number,
    bang: number,
    left: string,
    right: string | undefined,
  ): number => {
    const leftChange = change(left);
    const rightChange = right === undefined ? undefined : change(right);
    if (leftChange?.kind === "delete" || rightChange?.kind === "delete") {
      out += deletedSheetRef;
      return consumeSheetTargetRef(formula, bang + 1);
    }
    if (leftChange === undefined && rightChange === undefined) {
      out += formula.slice(start, bang + 1);
    } else if (right === undefined) {
      out += `${formatSheetPrefix(leftChange?.name ?? left)}!`;
    } else {
      out += `${formatSheetRangePrefix(leftChange?.name ?? left, rightChange?.name ?? right)}!`;
    }
    return bang + 1;
  };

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
        i =
          colonIdx >= 0
            ? writeReference(
                start,
                bangIdx,
                unescaped.slice(0, colonIdx),
                unescaped.slice(colonIdx + 1),
              )
            : writeReference(start, bangIdx, unescaped, undefined);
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

    // 4. Unquoted sheet reference (`Name!` or `Name:Other!` / `Other:Name!`).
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
        i = writeReference(i, bang1, ident1, undefined);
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
          i = writeReference(i, bang2, ident1, ident2);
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

/**
 * Each sheet reference whose name `renamed` gives a new name for (it
 * answers `undefined` for a name to keep) reads by that name, in one pass.
 */
export const renameSheetsInFormula = (
  formula: string,
  renamed: (name: string) => string | undefined,
): string =>
  changeSheetReferencesInFormula(formula, (name) => {
    const next = renamed(name);
    return next === undefined ? undefined : { kind: "rename", name: next };
  });

/**
 * Rewrites Excel sheet references to `oldName` (`OldName!A1`, `'Old Name'!A1`,
 * and 3D sheet ranges like `OldName:Sheet3!A1`) to read `newName`.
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
 * Permanently rewrites every reference to a deleted worksheet inside a formula
 * (e.g. `Sheet2!A1`, `'Sheet 2'!$A$1:$B$5`, `Sheet1:Sheet2!A1`) to `#REF!` so
 * recreating a worksheet with the same name can never silently rebind stale
 * formulas to the new sheet.
 */
export const invalidateDeletedSheetReferencesInFormula = (
  formula: string,
  deletedName: string,
): string => {
  if (deletedName.length === 0) {
    return formula;
  }
  const deletedLower = deletedName.toLowerCase();
  return changeSheetReferencesInFormula(formula, (name) =>
    name.toLowerCase() === deletedLower ? { kind: "delete" } : undefined,
  );
};
