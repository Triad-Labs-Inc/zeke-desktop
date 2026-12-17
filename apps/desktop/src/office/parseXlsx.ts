import {
  createXlsxFidelityCollector,
  hasCachedFormulaValue,
  xlsxMaxTotalXmlNodes,
  type XlsxFidelityReport,
} from "./inspectXlsxFidelity.ts";
import {
  defaultZipSecurityLimits,
  OfficeParseError,
  openSafeZip,
  type ZipSecurityLimits,
} from "./ooxmlZip.ts";
import {
  parseSafeXml,
  resolveOoxmlTarget,
  type SharedXmlNodeCounter,
  xmlChild,
  xmlChildren,
  xmlCollectText,
  xmlNamespacedAttr,
  type XmlNode,
} from "./safeXml.ts";

/**
 * Pure read-only OOXML `.xlsx` workbook parser for the sandboxed `blob:` Web Worker.
 * Never executes macros (`vbaProject.bin` is ignored), never fetches external links,
 * enforces strict sheet/row/column/cell limits, flags uncached formulas (`<f>`
 * without `<v>`), and surfaces explicit OOXML fidelity disclosures.
 */

export const xlsxMaxSheets = 64;
export const xlsxMaxCellsTotal = 250_000;
export const xlsxMaxRowsPerSheet = 50_000;
export const xlsxMaxColsPerSheet = 256;
export const xlsxMaxExpandedTextChars = 4_000_000;
const xlsxMaxCellTextChars = 8_192;

export type XlsxCellKind = "number" | "string" | "boolean" | "date" | "error" | "empty";

export interface ParsedXlsxCell {
  readonly row: number; // 0-based
  readonly col: number; // 0-based
  readonly ref: string;
  readonly display: string;
  readonly formula?: string;
  /** True when `<f>` is present without a cached `<v>` value in the `.xlsx` XML. */
  readonly uncachedFormula?: boolean;
  readonly kind: XlsxCellKind;
  readonly align: "left" | "right" | "center";
}

export interface ParsedXlsxSheet {
  readonly name: string;
  readonly rowCount: number;
  readonly colCount: number;
  readonly frozenRows: number;
  readonly frozenCols: number;
  readonly colWidths: Readonly<Record<number, number>>;
  readonly cells: ReadonlyArray<ParsedXlsxCell>;
  readonly uncachedFormulaCount: number;
  readonly truncated: boolean;
}

export interface ParsedXlsxWorkbook {
  readonly sheets: ReadonlyArray<ParsedXlsxSheet>;
  readonly totalCells: number;
  readonly truncated: boolean;
  readonly fidelity: XlsxFidelityReport;
  readonly warnings: ReadonlyArray<string>;
}

export interface ParseXlsxOptions {
  readonly zipLimits?: ZipSecurityLimits;
  readonly maxCellsTotal?: number;
}

const builtInNumFmts: Readonly<Record<number, string>> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: "$#,##0;($#,##0)",
  6: "$#,##0;[Red]($#,##0)",
  7: "$#,##0.00;($#,##0.00)",
  8: "$#,##0.00;[Red]($#,##0.00)",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  14: "yyyy-mm-dd",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "yyyy-mm-dd h:mm",
  37: "#,##0;(#,##0)",
  38: "#,##0;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  44: "$#,##0.00",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mm:ss.0",
  48: "##0.0E+0",
};

export const xlsxColIndexToLetters = (colIndex: number): string => {
  let n = colIndex + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
};

const parseCellRef = (ref: string): { readonly row: number; readonly col: number } | null => {
  const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})$/.exec(ref);
  if (match === null) {
    return null;
  }
  const letters = match[1]!.toUpperCase();
  const rowNum = Number.parseInt(match[2]!, 10);
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return { row: rowNum - 1, col: col - 1 };
};

const stripQuotedAndEscapes = (fmt: string): string =>
  fmt.replace(/"[^"]*"/g, "").replace(/\\./g, "");

const stripQuotedAndColors = (fmt: string): string =>
  stripQuotedAndEscapes(fmt).replace(/\[[^\]]*\]/g, "");

type TemporalFormatKind =
  | { readonly kind: "none" }
  | {
      readonly kind: "elapsed";
      readonly unit: "h" | "m" | "s";
      readonly hasMinutes: boolean;
      readonly hasSeconds: boolean;
    }
  | {
      readonly kind: "time";
      readonly hasHours: boolean;
      readonly hasSeconds: boolean;
      readonly amPm: boolean;
    }
  | {
      readonly kind: "date";
      readonly includeTime: boolean;
      readonly includeSeconds: boolean;
    };

const classifyTemporalFormat = (
  numFmtId: number,
  formatCode: string | undefined,
): TemporalFormatKind => {
  const effective = formatCode ?? builtInNumFmts[numFmtId] ?? "General";
  if (effective === "General" || effective === "@") {
    return { kind: "none" };
  }
  const primaryRaw = stripQuotedAndEscapes(effective.split(";")[0] ?? "");
  const elapsedMatch = /\[(h+|m+|s+)\]/i.exec(primaryRaw);
  if (numFmtId === 46 || elapsedMatch !== null) {
    const unitChar = (elapsedMatch?.[1]?.[0] ?? "h").toLowerCase();
    const unit: "h" | "m" | "s" = unitChar === "m" ? "m" : unitChar === "s" ? "s" : "h";
    const afterBrackets = primaryRaw.replace(/\[[^\]]*\]/g, "");
    const hasMinutes = unit === "h" && /m/i.test(afterBrackets);
    const hasSeconds = unit !== "s" && /s/i.test(afterBrackets);
    return { kind: "elapsed", unit, hasMinutes, hasSeconds };
  }

  const primary = stripQuotedAndColors(effective.split(";")[0] ?? "");
  const builtInTemporal = (numFmtId >= 14 && numFmtId <= 22) || numFmtId === 45 || numFmtId === 47;
  const looksTemporal =
    builtInTemporal || (/[ymdhs]/i.test(primary) && !/[#0]/.test(primary.replace(/\.0+/, "")));
  if (!looksTemporal) {
    return { kind: "none" };
  }

  const lower = primary.toLowerCase();
  const withoutAmPm = lower.replace(/am\/pm|a\/p/g, "");
  const amPm = lower !== withoutAmPm;
  const hasHours = /h/.test(withoutAmPm);
  const hasSeconds = /s/.test(withoutAmPm);
  const hasDateTokens = /[yd]/.test(withoutAmPm);
  const hasTimeTokens = hasHours || hasSeconds || numFmtId === 45 || numFmtId === 47;

  if (hasTimeTokens && !hasDateTokens) {
    return { kind: "time", hasHours, hasSeconds, amPm };
  }
  return { kind: "date", includeTime: hasTimeTokens, includeSeconds: hasSeconds };
};

const formatElapsedDuration = (
  serial: number,
  spec: Extract<TemporalFormatKind, { readonly kind: "elapsed" }>,
): string => {
  if (!Number.isFinite(serial)) {
    return String(serial);
  }
  const sign = serial < 0 ? "-" : "";
  const totalSeconds = Math.round(Math.abs(serial) * 86_400);
  if (spec.unit === "s") {
    return `${sign}${totalSeconds}`;
  }
  if (spec.unit === "m") {
    const totalMinutes = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return spec.hasSeconds
      ? `${sign}${totalMinutes}:${String(secs).padStart(2, "0")}`
      : `${sign}${totalMinutes}`;
  }
  const totalHours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (spec.hasSeconds) {
    return `${sign}${totalHours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  if (spec.hasMinutes) {
    return `${sign}${totalHours}:${String(mins).padStart(2, "0")}`;
  }
  return `${sign}${totalHours}`;
};

const formatTimeOfDay = (
  serial: number,
  spec: Extract<TemporalFormatKind, { readonly kind: "time" }>,
): string => {
  if (!Number.isFinite(serial)) {
    return String(serial);
  }
  const totalSeconds = Math.round(serial * 86_400);
  const daySeconds = ((totalSeconds % 86_400) + 86_400) % 86_400;
  const hours24 = Math.floor(daySeconds / 3600);
  const mins = Math.floor((daySeconds % 3600) / 60);
  const secs = daySeconds % 60;

  if (!spec.hasHours) {
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  if (spec.amPm) {
    const suffix = hours24 >= 12 ? "PM" : "AM";
    const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
    const base = `${hours12}:${String(mins).padStart(2, "0")}`;
    return spec.hasSeconds
      ? `${base}:${String(secs).padStart(2, "0")} ${suffix}`
      : `${base} ${suffix}`;
  }
  const base = `${String(hours24).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
  return spec.hasSeconds ? `${base}:${String(secs).padStart(2, "0")}` : base;
};

const formatExcelSerialDate = (
  serial: number,
  date1904: boolean,
  includeTime: boolean,
  includeSeconds: boolean,
): string => {
  if (!Number.isFinite(serial)) {
    return String(serial);
  }
  // Excel's 1900 date system includes a fictitious leap day at serial 60
  // (1900-02-29): serials 1..59 map from 1899-12-31 (serial 1 = 1900-01-01),
  // serial 60 maps explicitly to 1900-02-29, and serials >= 61 map from 1899-12-30.
  if (!date1904 && Math.floor(serial) === 60) {
    if (!includeTime) {
      return "1900-02-29";
    }
    const fracMs = Math.max(0, Math.round((serial - 60) * 86_400_000));
    const t = new Date(fracMs);
    const hh = String(t.getUTCHours()).padStart(2, "0");
    const mi = String(t.getUTCMinutes()).padStart(2, "0");
    if (!includeSeconds) {
      return `1900-02-29 ${hh}:${mi}`;
    }
    const ss = String(t.getUTCSeconds()).padStart(2, "0");
    return `1900-02-29 ${hh}:${mi}:${ss}`;
  }
  const baseUtc = date1904
    ? Date.UTC(1904, 0, 1)
    : serial < 60
      ? Date.UTC(1899, 11, 31)
      : Date.UTC(1899, 11, 30);
  const ms = Math.round(serial * 86_400_000);
  const d = new Date(baseUtc + ms);
  if (Number.isNaN(d.getTime())) {
    return String(serial);
  }
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  if (!includeTime) {
    return `${yyyy}-${mm}-${dd}`;
  }
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  if (!includeSeconds) {
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
};

const formatScientificValue = (
  value: number,
  decimals: number,
  expDigits: number,
  explicitPlus: boolean,
): string => {
  const [mantissa, rawExp = "+0"] = value.toExponential(decimals).split("e");
  const isNegExp = rawExp.startsWith("-");
  const sign = isNegExp ? "-" : explicitPlus ? "+" : "";
  const digits = rawExp.replace(/^[+-]/, "").padStart(Math.max(2, expDigits), "0");
  return `${mantissa}E${sign}${digits}`;
};

const extractCurrencySymbol = (formatCode: string): string | null => {
  const bracketCurrency = /\[\$([^-\]]+)/.exec(formatCode);
  if (bracketCurrency?.[1] !== undefined && bracketCurrency[1].length > 0) {
    return bracketCurrency[1];
  }
  const cleaned = formatCode.replace(/\[[^\]]*\]/g, "");
  const plainSymbol = /([$€£¥₹])/.exec(cleaned);
  return plainSymbol?.[1] ?? null;
};

const countDecimalPlaces = (section: string): number => {
  const dot = section.indexOf(".");
  if (dot < 0) {
    return 0;
  }
  let places = 0;
  for (let i = dot + 1; i < section.length; i += 1) {
    const ch = section[i];
    if (ch === "0" || ch === "#") {
      places += 1;
    } else {
      break;
    }
  }
  return Math.min(places, 6);
};

const formatNumericValue = (
  value: number,
  numFmtId: number,
  formatCode: string | undefined,
  date1904: boolean,
): { readonly display: string; readonly kind: "number" | "date" } => {
  if (!Number.isFinite(value)) {
    return { display: String(value), kind: "number" };
  }
  const effectiveCode = formatCode ?? builtInNumFmts[numFmtId] ?? "General";
  const temporal = classifyTemporalFormat(numFmtId, effectiveCode);
  if (temporal.kind === "elapsed") {
    return { display: formatElapsedDuration(value, temporal), kind: "date" };
  }
  if (temporal.kind === "time") {
    return { display: formatTimeOfDay(value, temporal), kind: "date" };
  }
  if (temporal.kind === "date") {
    return {
      display: formatExcelSerialDate(
        value,
        date1904,
        temporal.includeTime,
        temporal.includeSeconds,
      ),
      kind: "date",
    };
  }

  const primary = effectiveCode.split(";")[0] ?? "General";
  if (primary === "General" || primary === "@") {
    const rounded =
      Math.abs(value) >= 1e12 ? value.toExponential(4) : String(Number(value.toPrecision(12)));
    return { display: rounded, kind: "number" };
  }

  const stripped = stripQuotedAndColors(primary);
  const sciMatch = /[eE]([+-])(0+)/.exec(stripped);
  if (sciMatch !== null || numFmtId === 11 || numFmtId === 48) {
    const mantissaPart = sciMatch !== null ? stripped.slice(0, sciMatch.index) : stripped;
    const sciDecimals = countDecimalPlaces(mantissaPart);
    const expDigits = sciMatch?.[2]?.length ?? 2;
    const explicitPlus = sciMatch?.[1] !== "-";
    return {
      display: formatScientificValue(value, sciDecimals, expDigits, explicitPlus),
      kind: "number",
    };
  }

  if (stripped.includes("?") || stripped.includes("/")) {
    return { display: String(Number(value.toPrecision(12))), kind: "number" };
  }

  const decimals = countDecimalPlaces(stripped);
  const useGrouping = stripped.includes(",");

  if (stripped.includes("%")) {
    const pct = value * 100;
    const formatted = pct.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
      useGrouping,
    });
    return { display: `${formatted}%`, kind: "number" };
  }

  const currency = extractCurrencySymbol(primary);
  if (currency !== null) {
    const negative = value < 0;
    const absFormatted = Math.abs(value).toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
      useGrouping: useGrouping || primary.includes(","),
    });
    const parensNegative = effectiveCode.includes("(") && effectiveCode.includes(")");
    const display = negative
      ? parensNegative
        ? `(${currency}${absFormatted})`
        : `-${currency}${absFormatted}`
      : `${currency}${absFormatted}`;
    return { display, kind: "number" };
  }

  if (/[0#]/.test(stripped)) {
    const formatted = value.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
      useGrouping,
    });
    return { display: formatted, kind: "number" };
  }

  return { display: String(value), kind: "number" };
};

const parseSharedStrings = (doc: XmlNode): ReadonlyArray<string> => {
  const list: Array<string> = [];
  for (const si of xmlChildren(doc, "si")) {
    const text = xmlCollectText(si);
    list.push(
      text.length > xlsxMaxCellTextChars ? `${text.slice(0, xlsxMaxCellTextChars)}…` : text,
    );
  }
  return list;
};

interface XlsxStyles {
  readonly xfNumFmtIds: ReadonlyArray<number>;
  readonly customNumFmts: ReadonlyMap<number, string>;
}

const parseStyles = (doc: XmlNode): XlsxStyles => {
  const customNumFmts = new Map<number, string>();
  const numFmtsNode = xmlChild(doc, "numFmts");
  if (numFmtsNode !== undefined) {
    for (const nf of xmlChildren(numFmtsNode, "numFmt")) {
      const id = Number.parseInt(nf.attrs.numFmtId ?? "", 10);
      const code = nf.attrs.formatCode;
      if (Number.isInteger(id) && code !== undefined) {
        customNumFmts.set(id, code);
      }
    }
  }
  const xfNumFmtIds: Array<number> = [];
  const cellXfsNode = xmlChild(doc, "cellXfs");
  if (cellXfsNode !== undefined) {
    for (const xf of xmlChildren(cellXfsNode, "xf")) {
      const id = Number.parseInt(xf.attrs.numFmtId ?? "0", 10);
      xfNumFmtIds.push(Number.isInteger(id) ? id : 0);
    }
  }
  return { xfNumFmtIds, customNumFmts };
};

const parseRels = (doc: XmlNode): ReadonlyMap<string, string> => {
  const rels = new Map<string, string>();
  for (const rel of xmlChildren(doc, "Relationship")) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target;
    const targetMode = rel.attrs.TargetMode;
    if (id !== undefined && target !== undefined && targetMode !== "External") {
      rels.set(id, target);
    }
  }
  return rels;
};

const clampCellText = (text: string): string =>
  text.length > xlsxMaxCellTextChars ? `${text.slice(0, xlsxMaxCellTextChars)}…` : text;

const parseWorksheet = (
  name: string,
  doc: XmlNode,
  sharedStrings: ReadonlyArray<string>,
  styles: XlsxStyles,
  date1904: boolean,
  remainingCellBudget: number,
  textBudget: { used: number; readonly max: number },
): ParsedXlsxSheet => {
  let frozenRows = 0;
  let frozenCols = 0;
  const sheetViews = xmlChild(doc, "sheetViews");
  const sheetView = sheetViews !== undefined ? xmlChild(sheetViews, "sheetView") : undefined;
  const pane = sheetView !== undefined ? xmlChild(sheetView, "pane") : undefined;
  if (pane !== undefined && (pane.attrs.state === "frozen" || pane.attrs.state === "frozenSplit")) {
    const ySplit = Number.parseInt(pane.attrs.ySplit ?? "0", 10);
    const xSplit = Number.parseInt(pane.attrs.xSplit ?? "0", 10);
    frozenRows = Number.isInteger(ySplit) && ySplit > 0 ? Math.min(ySplit, 20) : 0;
    frozenCols = Number.isInteger(xSplit) && xSplit > 0 ? Math.min(xSplit, 12) : 0;
  }

  const colWidths: Record<number, number> = {};
  const colsNode = xmlChild(doc, "cols");
  if (colsNode !== undefined) {
    for (const col of xmlChildren(colsNode, "col")) {
      const minCol = Number.parseInt(col.attrs.min ?? "", 10);
      const maxCol = Number.parseInt(col.attrs.max ?? "", 10);
      const widthChars = Number.parseFloat(col.attrs.width ?? "");
      if (
        Number.isInteger(minCol) &&
        Number.isInteger(maxCol) &&
        Number.isFinite(widthChars) &&
        widthChars > 0
      ) {
        const px = Math.round(Math.max(56, Math.min(420, widthChars * 7.8 + 14)));
        const end = Math.min(maxCol, xlsxMaxColsPerSheet);
        for (let c = Math.max(1, minCol); c <= end; c += 1) {
          colWidths[c - 1] = px;
        }
      }
    }
  }

  const cells: Array<ParsedXlsxCell> = [];
  let maxRow = 0;
  let maxCol = 0;
  let uncachedFormulaCount = 0;
  let truncated = false;
  let budgetExhausted = false;

  const sheetData = xmlChild(doc, "sheetData");
  if (sheetData !== undefined) {
    let implicitRow = 0;
    for (const rowNode of xmlChildren(sheetData, "row")) {
      const explicitRow = Number.parseInt(rowNode.attrs.r ?? "", 10);
      const rowIndex =
        Number.isInteger(explicitRow) && explicitRow > 0 ? explicitRow - 1 : implicitRow;
      implicitRow = rowIndex + 1;
      if (rowIndex >= xlsxMaxRowsPerSheet) {
        truncated = true;
        break;
      }

      let implicitCol = 0;
      for (const cNode of xmlChildren(rowNode, "c")) {
        if (cells.length >= remainingCellBudget) {
          truncated = true;
          budgetExhausted = true;
          break;
        }
        const rawRef = cNode.attrs.r;
        const parsedRef = rawRef !== undefined ? parseCellRef(rawRef) : null;
        const colIndex = parsedRef !== null ? parsedRef.col : implicitCol;
        const actualRow = parsedRef !== null ? parsedRef.row : rowIndex;
        implicitCol = colIndex + 1;
        if (
          colIndex < 0 ||
          colIndex >= xlsxMaxColsPerSheet ||
          actualRow < 0 ||
          actualRow >= xlsxMaxRowsPerSheet
        ) {
          truncated = true;
          continue;
        }

        const fNode = xmlChild(cNode, "f");
        const vNode = xmlChild(cNode, "v");
        const isNode = xmlChild(cNode, "is");
        const rawFormula = fNode !== undefined ? xmlCollectText(fNode).trim() : "";
        const formula = rawFormula.length > 0 ? `=${clampCellText(rawFormula)}` : undefined;
        const rawValue = vNode !== undefined ? xmlCollectText(vNode) : "";
        const cellType = cNode.attrs.t ?? "";
        const styleIdx = Number.parseInt(cNode.attrs.s ?? "", 10);
        const numFmtId =
          Number.isInteger(styleIdx) && styleIdx >= 0 ? (styles.xfNumFmtIds[styleIdx] ?? 0) : 0;
        const customFormat = styles.customNumFmts.get(numFmtId);

        let display = "";
        let kind: XlsxCellKind = "empty";
        let align: "left" | "right" | "center" = "left";
        let uncachedFormula = false;

        if (fNode !== undefined && !hasCachedFormulaValue(cNode, vNode, isNode)) {
          // Formula cell with no cached value (for any OOXML cell type): flag
          // explicitly so the viewer never misleads the user into thinking it
          // evaluated to blank, FALSE, or #ERROR.
          uncachedFormula = true;
          uncachedFormulaCount += 1;
        } else if (cellType === "s") {
          const sstIdx = Number.parseInt(rawValue, 10);
          display = Number.isInteger(sstIdx) ? (sharedStrings[sstIdx] ?? "") : "";
          kind = "string";
        } else if (cellType === "inlineStr") {
          display = clampCellText(isNode !== undefined ? xmlCollectText(isNode) : "");
          kind = "string";
        } else if (cellType === "str") {
          display = clampCellText(rawValue);
          kind = "string";
        } else if (cellType === "b") {
          display = rawValue === "1" ? "TRUE" : "FALSE";
          kind = "boolean";
          align = "center";
        } else if (cellType === "e") {
          display = clampCellText(rawValue || "#ERROR");
          kind = "error";
          align = "center";
        } else if (rawValue.length > 0) {
          const num = Number(rawValue);
          if (Number.isFinite(num)) {
            const formatted = formatNumericValue(num, numFmtId, customFormat, date1904);
            display = formatted.display;
            kind = formatted.kind;
            align = "right";
          } else {
            display = clampCellText(rawValue);
            kind = "string";
          }
        } else {
          continue;
        }

        const ref = `${xlsxColIndexToLetters(colIndex)}${actualRow + 1}`;
        textBudget.used += display.length + (formula?.length ?? 0);
        if (textBudget.used > textBudget.max) {
          throw new OfficeParseError(
            "uncompressed_cap",
            `Spreadsheet expanded text exceeds maximum preview budget (${textBudget.max.toLocaleString()} characters).`,
          );
        }
        cells.push({
          row: actualRow,
          col: colIndex,
          ref,
          display,
          ...(formula !== undefined ? { formula } : {}),
          ...(uncachedFormula ? { uncachedFormula: true } : {}),
          kind,
          align,
        });
        if (actualRow + 1 > maxRow) {
          maxRow = actualRow + 1;
        }
        if (colIndex + 1 > maxCol) {
          maxCol = colIndex + 1;
        }
      }
      if (budgetExhausted) {
        break;
      }
    }
  }

  return {
    name,
    rowCount: Math.max(maxRow, frozenRows),
    colCount: Math.max(maxCol, frozenCols),
    frozenRows,
    frozenCols,
    colWidths,
    cells,
    uncachedFormulaCount,
    truncated,
  };
};

export const parseXlsxWorkbook = async (
  bytes: Uint8Array,
  options: ParseXlsxOptions = {},
): Promise<ParsedXlsxWorkbook> => {
  const zip = openSafeZip(bytes, options.zipLimits ?? defaultZipSecurityLimits);
  const workbookEntry = zip.entries.has("xl/workbook.xml") ? "xl/workbook.xml" : null;
  if (workbookEntry === null) {
    throw new OfficeParseError("unsupported_format", "Not a valid .xlsx spreadsheet archive.");
  }

  const sharedNodeCounter: SharedXmlNodeCounter = { count: 0, maxNodes: xlsxMaxTotalXmlNodes };

  const workbookXml = parseSafeXml(await zip.readEntryText(workbookEntry), { sharedNodeCounter });
  const workbookPr = xmlChild(workbookXml, "workbookPr");
  const date1904 = workbookPr?.attrs.date1904 === "1" || workbookPr?.attrs.date1904 === "true";

  const relsEntry = "xl/_rels/workbook.xml.rels";
  const rels = zip.entries.has(relsEntry)
    ? parseRels(parseSafeXml(await zip.readEntryText(relsEntry), { sharedNodeCounter }))
    : new Map<string, string>();

  const sharedStrings = zip.entries.has("xl/sharedStrings.xml")
    ? parseSharedStrings(
        parseSafeXml(await zip.readEntryText("xl/sharedStrings.xml"), { sharedNodeCounter }),
      )
    : [];

  const styles = zip.entries.has("xl/styles.xml")
    ? parseStyles(parseSafeXml(await zip.readEntryText("xl/styles.xml"), { sharedNodeCounter }))
    : { xfNumFmtIds: [], customNumFmts: new Map<number, string>() };

  const sheetsNode = xmlChild(workbookXml, "sheets");
  const sheetNodes = sheetsNode !== undefined ? xmlChildren(sheetsNode, "sheet") : [];
  if (sheetNodes.length === 0) {
    throw new OfficeParseError("unsupported_format", "Workbook contains no worksheets.");
  }

  const maxCellsTotal = options.maxCellsTotal ?? xlsxMaxCellsTotal;
  const textBudget = { used: 0, max: xlsxMaxExpandedTextChars };
  const sheets: Array<ParsedXlsxSheet> = [];
  const collector = createXlsxFidelityCollector(
    zip,
    sheetNodes.length > 1,
    sharedNodeCounter,
    date1904,
  );
  let totalCells = 0;
  let workbookTruncated = sheetNodes.length > xlsxMaxSheets;

  for (const sheetNode of sheetNodes.slice(0, xlsxMaxSheets)) {
    const sheetName = (sheetNode.attrs.name ?? `Sheet ${sheets.length + 1}`).slice(0, 128);
    const relId = xmlNamespacedAttr(sheetNode, "id");
    const target = relId !== undefined ? rels.get(relId) : undefined;
    const resolvedTarget = target !== undefined ? resolveOoxmlTarget(workbookEntry, target) : null;
    if (resolvedTarget === null || !zip.entries.has(resolvedTarget)) {
      continue;
    }

    const remaining = Math.max(0, maxCellsTotal - totalCells);
    const sheetDoc = parseSafeXml(await zip.readEntryText(resolvedTarget), { sharedNodeCounter });
    collector.inspectWorksheet(sheetName, sheetDoc);
    const parsed = parseWorksheet(
      sheetName,
      sheetDoc,
      sharedStrings,
      styles,
      date1904,
      remaining,
      textBudget,
    );
    sheets.push(parsed);
    totalCells += parsed.cells.length;
    if (parsed.truncated) {
      workbookTruncated = true;
    }
  }

  if (sheets.length === 0) {
    throw new OfficeParseError("unsupported_format", "No readable worksheets found in workbook.");
  }

  const fidelity = await collector.finalize();

  return {
    sheets,
    totalCells,
    truncated: workbookTruncated,
    fidelity,
    warnings: fidelity.warnings,
  };
};
