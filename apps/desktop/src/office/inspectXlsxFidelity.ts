import { studioMaxSheetCols, studioMaxSheetRows, studioMaxSheets } from "@zeke/shared/studioSheets";
import {
  defaultZipSecurityLimits,
  OfficeParseError,
  openSafeZip,
  type OfficeParseErrorCode,
  type SafeZipArchive,
  type ZipSecurityLimits,
} from "./ooxmlZip.ts";
import {
  parseSafeXml,
  resolveOoxmlTarget,
  scanSafeXmlLimits,
  type SharedXmlNodeCounter,
  xmlChild,
  xmlChildren,
  xmlCollectText,
  xmlNamespacedAttr,
  type XmlNode,
} from "./safeXml.ts";

/**
 * Pure, zero-Node OOXML `.xlsx` fidelity inspector shared by:
 * 1. The sandboxed `blob:` Office Web Worker (`parseXlsx.ts`) for raw `.xlsx`
 *    read-only previews.
 * 2. Electron Main (`studioSheetsImport.ts`) before importing `.xlsx` into an
 *    editable native `.sheets.json` copy via IronCalc WASM.
 *
 * Detects uncached formulas (`<f>` without a cached value), embedded OOXML
 * charts, comments & threaded comments, data validation, conditional
 * formatting, pivot tables, VBA macros, external workbook links, merged cells,
 * and out-of-bounds cells so lossy or unsupported OOXML features are ALWAYS
 * disclosed explicitly.
 *
 * Security invariants:
 * - Processes worksheets incrementally (no simultaneous retention of 64 sheet
 *   DOM trees) under a workbook-wide cumulative XML node budget.
 * - Rethrows ZIP/XXE security errors from comment parts instead of swallowing.
 * - In pre-import inspection (`inspectXlsxFidelity`), rejects >`studioMaxSheets`
 *   up front, bounded-decompresses every archive entry so forged central-dir
 *   sizes cannot smuggle a zip bomb into IronCalc WASM, and checks every XML
 *   part for forbidden `<!DOCTYPE` / `<!ENTITY` declarations.
 */

export const xlsxMaxTotalXmlNodes = 500_000;

export interface XlsxFidelityReport {
  readonly uncachedFormulaCount: number;
  readonly uncachedFormulaSamples: ReadonlyArray<string>;
  readonly chartCount: number;
  readonly commentCount: number;
  readonly threadedCommentCount: number;
  readonly dataValidationCount: number;
  readonly conditionalFormattingCount: number;
  readonly pivotTableCount: number;
  readonly hasVbaMacros: boolean;
  readonly externalLinkCount: number;
  readonly mergedCellCount: number;
  readonly pictureCount: number;
  /** Text boxes and shapes, which a drawing has as one kind. */
  readonly shapeCount: number;
  readonly hyperlinkCount: number;
  /** Whether a sheet people see hides rows or columns of its own. */
  readonly hasHiddenRowsOrColumns: boolean;
  readonly outOfBoundsRowCount: number;
  readonly outOfBoundsColCount: number;
  readonly usesDate1904: boolean;
  /** Calm, factual disclosures for raw read-only `.xlsx` preview. */
  readonly warnings: ReadonlyArray<string>;
  /** Calm, factual disclosures when importing `.xlsx` into an editable `.sheets.json` copy. */
  readonly importWarnings: ReadonlyArray<string>;
}

export interface ParsedWorksheetForInspection {
  readonly name: string;
  readonly doc: XmlNode;
}

const maxSampleRefs = 5;

const rethrowSecurityErrorCodes: ReadonlySet<OfficeParseErrorCode> = new Set([
  "archive_too_large",
  "too_many_entries",
  "uncompressed_cap",
  "malformed_zip",
  "xxe_rejected",
]);

const isSecurityOfficeParseError = (error: unknown): boolean => {
  if (!(error instanceof OfficeParseError)) {
    return false;
  }
  if (rethrowSecurityErrorCodes.has(error.code)) {
    return true;
  }
  return (
    error.code === "malformed_xml" &&
    (error.message.includes("node limit") || error.message.includes("maximum depth"))
  );
};

/**
 * Determines whether an OOXML formula cell `<c><f>...</f>...</c>` contains a
 * cached result value.
 * - `t="str"`: an explicit `<v/>` or `<v></v>` caches the empty string `""`;
 *   only a missing `<v>` element is uncached.
 * - `t="inlineStr"`: an explicit `<is>` element carries the cached string.
 * - All other types (`""`, `"n"`, `"b"`, `"s"`, `"e"`): requires a `<v>`
 *   element with non-empty text.
 */
export const hasCachedFormulaValue = (
  cNode: XmlNode,
  vNode: XmlNode | undefined,
  isNode: XmlNode | undefined,
): boolean => {
  const cellType = cNode.attrs.t ?? "";
  if (cellType === "str") {
    return vNode !== undefined;
  }
  if (cellType === "inlineStr") {
    return isNode !== undefined;
  }
  return vNode !== undefined && xmlCollectText(vNode).length > 0;
};

const parseCellCoords = (ref: string): { readonly row: number; readonly col: number } | null => {
  const match = /^([A-Za-z]{1,4})([1-9][0-9]{0,7})$/.exec(ref);
  if (match === null) {
    return null;
  }
  const letters = match[1]!.toUpperCase();
  const row = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(row) || row < 1) {
    return null;
  }
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col >= 1 ? { row, col } : null;
};

const colNumberToLetters = (col: number): string => {
  let n = col;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
};

const countDescendantsByLocalName = (root: XmlNode, localName: string): number => {
  let count = 0;
  const stack: Array<XmlNode> = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.local === localName) {
      count += 1;
    }
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push(node.children[i]!);
    }
  }
  return count;
};

const plural = (count: number, singular: string, pluralWord: string): string =>
  `${count} ${count === 1 ? singular : pluralWord}`;

const buildFidelityWarnings = (
  counts: Omit<XlsxFidelityReport, "warnings" | "importWarnings">,
): {
  readonly warnings: ReadonlyArray<string>;
  readonly importWarnings: ReadonlyArray<string>;
} => {
  const previewWarnings: Array<string> = [];
  const importWarnings: Array<string> = [];

  if (counts.uncachedFormulaCount > 0) {
    const samples =
      counts.uncachedFormulaSamples.length > 0
        ? ` (${counts.uncachedFormulaSamples.join(", ")}${counts.uncachedFormulaCount > counts.uncachedFormulaSamples.length ? ", …" : ""})`
        : "";
    previewWarnings.push(
      `${plural(counts.uncachedFormulaCount, "formula cell has", "formula cells have")} no cached value in this .xlsx file${samples} and cannot be calculated in read-only preview. Edit as Studio Sheet to recalculate with IronCalc.`,
    );
    importWarnings.push(
      `${plural(counts.uncachedFormulaCount, "formula cell had", "formula cells had")} no cached value in the original .xlsx file${samples} and ${counts.uncachedFormulaCount === 1 ? "was" : "were"} recalculated during import.`,
    );
  }

  if (counts.chartCount > 0) {
    const msg = `Workbook contains ${plural(counts.chartCount, "embedded OOXML chart", "embedded OOXML charts")}, which ${counts.chartCount === 1 ? "is" : "are"} not imported into native Sheets. The original .xlsx file is preserved untouched.`;
    previewWarnings.push(
      `Workbook contains ${plural(counts.chartCount, "embedded OOXML chart", "embedded OOXML charts")}, which ${counts.chartCount === 1 ? "is" : "are"} not shown in read-only preview.`,
    );
    importWarnings.push(msg);
  }

  const totalComments = counts.commentCount + counts.threadedCommentCount;
  if (totalComments > 0) {
    const threadedSuffix =
      counts.threadedCommentCount > 0 ? ` (including ${counts.threadedCommentCount} threaded)` : "";
    previewWarnings.push(
      `Workbook contains ${plural(totalComments, "cell comment", "cell comments")}${threadedSuffix}, which ${totalComments === 1 ? "is" : "are"} not shown in read-only preview.`,
    );
    importWarnings.push(
      `Workbook contains ${plural(totalComments, "cell comment", "cell comments")}${threadedSuffix}, which cannot be imported into native Sheets. The original .xlsx file is preserved untouched.`,
    );
  }

  if (counts.dataValidationCount > 0) {
    previewWarnings.push(
      `Workbook contains ${plural(counts.dataValidationCount, "data validation rule", "data validation rules")}, which ${counts.dataValidationCount === 1 ? "is" : "are"} not enforced in preview.`,
    );
    importWarnings.push(
      `Workbook contains ${plural(counts.dataValidationCount, "data validation rule", "data validation rules")}, which cannot be imported into native Sheets. The original .xlsx file is preserved untouched.`,
    );
  }

  if (counts.conditionalFormattingCount > 0) {
    const msg = `Workbook contains ${plural(counts.conditionalFormattingCount, "conditional formatting rule", "conditional formatting rules")}, which ${counts.conditionalFormattingCount === 1 ? "is" : "are"} not preserved in native Sheets.`;
    previewWarnings.push(msg);
    importWarnings.push(msg);
  }

  if (counts.pivotTableCount > 0) {
    const msg = `Workbook contains ${plural(counts.pivotTableCount, "pivot table", "pivot tables")}, which cannot be imported into native Sheets.`;
    previewWarnings.push(msg);
    importWarnings.push(msg);
  }

  if (counts.hasVbaMacros) {
    const msg =
      "Workbook contains VBA macros, which are never executed and cannot be imported into native Sheets.";
    previewWarnings.push(msg);
    importWarnings.push(msg);
  }

  if (counts.externalLinkCount > 0) {
    const msg = `Workbook references ${plural(counts.externalLinkCount, "external workbook link", "external workbook links")}, which are never fetched and may not resolve offline.`;
    previewWarnings.push(msg);
    importWarnings.push(msg);
  }

  if (counts.mergedCellCount > 0) {
    previewWarnings.push(
      `Workbook contains ${plural(counts.mergedCellCount, "merged cell range", "merged cell ranges")}.`,
    );
    importWarnings.push(
      `Workbook contains ${plural(counts.mergedCellCount, "merged cell range", "merged cell ranges")}; merged ranges are unmerged when imported into native Sheets.`,
    );
  }

  if (counts.outOfBoundsRowCount > 0 || counts.outOfBoundsColCount > 0) {
    importWarnings.push(
      `Workbook contains cells outside Studio's grid bounds (${studioMaxSheetRows.toLocaleString()} rows × ${studioMaxSheetCols} columns) that could not be imported.`,
    );
  }

  if (counts.usesDate1904) {
    importWarnings.push(
      "Workbook uses the legacy 1904 date system, which is not supported for editable Sheets import. The original .xlsx file is preserved untouched.",
    );
  }

  return { warnings: previewWarnings, importWarnings };
};

export interface XlsxFidelityCollector {
  /** `isHidden`: the workbook hides the whole sheet. */
  readonly inspectWorksheet: (name: string, doc: XmlNode, isHidden?: boolean) => void;
  readonly finalize: (options?: {
    readonly alreadyReadEntries?: ReadonlySet<string>;
    readonly verifyRemainingArchiveEntries?: boolean;
  }) => Promise<XlsxFidelityReport>;
}

/**
 * Incremental `.xlsx` fidelity collector that inspects each worksheet DOM one
 * at a time so callers never need to retain all 64 worksheet DOM trees in RAM.
 */
export const createXlsxFidelityCollector = (
  zip: SafeZipArchive,
  multiSheet: boolean,
  sharedNodeCounter?: SharedXmlNodeCounter,
  usesDate1904 = false,
): XlsxFidelityCollector => {
  let uncachedFormulaCount = 0;
  const uncachedFormulaSamples: Array<string> = [];
  let dataValidationCount = 0;
  let conditionalFormattingCount = 0;
  let mergedCellCount = 0;
  let hyperlinkCount = 0;
  let hasHiddenRowsOrColumns = false;
  let outOfBoundsRowCount = 0;
  let outOfBoundsColCount = 0;

  const inspectWorksheet = (name: string, doc: XmlNode, isHidden = false): void => {
    const links = xmlChild(doc, "hyperlinks");
    if (links !== undefined) {
      hyperlinkCount += xmlChildren(links, "hyperlink").length;
    }
    if (!isHidden) {
      hasHiddenRowsOrColumns ||= [
        ...xmlChildren(doc, "cols").flatMap((cols) => cols.children),
        ...(xmlChild(doc, "sheetData")?.children ?? []),
      ].some((each) => each.attrs.hidden === "1" || each.attrs.hidden === "true");
    }
    const dvsNode = xmlChild(doc, "dataValidations");
    if (dvsNode !== undefined) {
      dataValidationCount += xmlChildren(dvsNode, "dataValidation").length;
    }
    // Also detect Excel x14 extension data validations and conditional formatting inside `<extLst>`.
    const extLst = xmlChild(doc, "extLst");
    if (extLst !== undefined) {
      dataValidationCount += countDescendantsByLocalName(extLst, "dataValidation");
      conditionalFormattingCount += countDescendantsByLocalName(extLst, "cfRule");
    }

    const cfNodes = xmlChildren(doc, "conditionalFormatting");
    for (const cfNode of cfNodes) {
      const rules = xmlChildren(cfNode, "cfRule").length;
      conditionalFormattingCount += Math.max(1, rules);
    }

    const mergeCellsNode = xmlChild(doc, "mergeCells");
    if (mergeCellsNode !== undefined) {
      mergedCellCount += xmlChildren(mergeCellsNode, "mergeCell").length;
    }

    const sheetData = xmlChild(doc, "sheetData");
    if (sheetData === undefined) {
      return;
    }

    let implicitRow = 1;
    for (const rowNode of xmlChildren(sheetData, "row")) {
      const explicitRow = Number.parseInt(rowNode.attrs.r ?? "", 10);
      const rowNum = Number.isInteger(explicitRow) && explicitRow > 0 ? explicitRow : implicitRow;
      implicitRow = rowNum + 1;

      let implicitCol = 1;
      for (const cNode of xmlChildren(rowNode, "c")) {
        const rawRef = cNode.attrs.r;
        const parsedRef = rawRef !== undefined ? parseCellCoords(rawRef) : null;
        const actualRow = parsedRef !== null ? parsedRef.row : rowNum;
        const actualCol = parsedRef !== null ? parsedRef.col : implicitCol;
        implicitCol = actualCol + 1;

        if (actualRow > studioMaxSheetRows) {
          outOfBoundsRowCount += 1;
        }
        if (actualCol > studioMaxSheetCols) {
          outOfBoundsColCount += 1;
        }

        const fNode = xmlChild(cNode, "f");
        if (fNode !== undefined) {
          const vNode = xmlChild(cNode, "v");
          const isNode = xmlChild(cNode, "is");
          if (!hasCachedFormulaValue(cNode, vNode, isNode)) {
            uncachedFormulaCount += 1;
            if (uncachedFormulaSamples.length < maxSampleRefs) {
              const cellAddr =
                rawRef !== undefined && rawRef.length > 0
                  ? rawRef
                  : `${colNumberToLetters(actualCol)}${actualRow}`;
              uncachedFormulaSamples.push(multiSheet ? `${name}!${cellAddr}` : cellAddr);
            }
          }
        }
      }
    }
  };

  const finalize = async (options?: {
    readonly alreadyReadEntries?: ReadonlySet<string>;
    readonly verifyRemainingArchiveEntries?: boolean;
  }): Promise<XlsxFidelityReport> => {
    let chartCount = 0;
    let commentCount = 0;
    let threadedCommentCount = 0;
    let pivotTableCount = 0;
    let hasVbaMacros = false;
    let externalLinkCount = 0;
    let pictureCount = 0;
    let shapeCount = 0;

    const commentEntries: Array<string> = [];
    const threadedCommentEntries: Array<string> = [];
    const drawingEntries: Array<string> = [];
    const readEntries = new Set<string>(options?.alreadyReadEntries ?? []);

    for (const entryName of zip.entries.keys()) {
      const lower = entryName.toLowerCase();
      if (lower.includes("/_rels/") || lower.endsWith(".rels")) {
        continue;
      }
      // Match chart parts (`chart1.xml`, `chartEx1.xml`) without triple-counting
      // Excel 2013+ companion `style*.xml` / `colors*.xml` parts.
      if (/^xl\/charts\/chart[^/]*\.xml$/.test(lower)) {
        chartCount += 1;
      } else if (/^xl\/(?:comments[^/]*|comments\/[^/]+)\.xml$/.test(lower)) {
        commentEntries.push(entryName);
      } else if (/^xl\/threadedcomments\/[^/]+\.xml$/.test(lower)) {
        threadedCommentEntries.push(entryName);
      } else if (/^xl\/pivottables\/[^/]+\.xml$/.test(lower)) {
        pivotTableCount += 1;
      } else if (lower.endsWith("vbaproject.bin")) {
        hasVbaMacros = true;
      } else if (/^xl\/externallinks\/[^/]+\.xml$/.test(lower)) {
        externalLinkCount += 1;
      } else if (/^xl\/drawings\/drawing[^/]*\.xml$/.test(lower)) {
        drawingEntries.push(entryName);
      }
    }

    const xmlOpts = sharedNodeCounter !== undefined ? { sharedNodeCounter } : undefined;

    for (const entry of commentEntries) {
      readEntries.add(entry);
      try {
        const doc = parseSafeXml(await zip.readEntryText(entry), xmlOpts);
        const commentList = xmlChild(doc, "commentList");
        const count = commentList !== undefined ? xmlChildren(commentList, "comment").length : 0;
        commentCount += Math.max(1, count);
      } catch (err) {
        if (isSecurityOfficeParseError(err)) {
          throw err;
        }
        commentCount += 1;
      }
    }

    for (const entry of threadedCommentEntries) {
      readEntries.add(entry);
      try {
        const doc = parseSafeXml(await zip.readEntryText(entry), xmlOpts);
        const count = xmlChildren(doc, "threadedComment").length;
        threadedCommentCount += Math.max(1, count);
      } catch (err) {
        if (isSecurityOfficeParseError(err)) {
          throw err;
        }
        threadedCommentCount += 1;
      }
    }

    for (const entry of drawingEntries) {
      readEntries.add(entry);
      try {
        const doc = parseSafeXml(await zip.readEntryText(entry), xmlOpts);
        pictureCount += countDescendantsByLocalName(doc, "pic");
        shapeCount += countDescendantsByLocalName(doc, "sp");
      } catch (err) {
        if (isSecurityOfficeParseError(err)) {
          throw err;
        }
        pictureCount += 1;
      }
    }

    // In pre-import mode (before handing raw bytes to IronCalc WASM), bounded-
    // decompress every remaining entry so forged central-directory sizes in
    // `xl/sharedStrings.xml`, `xl/styles.xml`, etc. cannot smuggle a zip bomb
    // or XXE payload past `openSafeZip`.
    if (options?.verifyRemainingArchiveEntries === true) {
      const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
      for (const entryName of zip.entries.keys()) {
        if (readEntries.has(entryName)) {
          continue;
        }
        const entryBytes = await zip.readEntryBytes(entryName);
        const lower = entryName.toLowerCase();
        if (lower.endsWith(".xml") || lower.endsWith(".rels")) {
          const decoded =
            entryBytes.byteLength >= 2 && entryBytes[0] === 0xff && entryBytes[1] === 0xfe
              ? new TextDecoder("utf-16le", { fatal: false }).decode(entryBytes)
              : entryBytes.byteLength >= 2 && entryBytes[0] === 0xfe && entryBytes[1] === 0xff
                ? new TextDecoder("utf-16be", { fatal: false }).decode(entryBytes)
                : utf8Decoder.decode(entryBytes);
          scanSafeXmlLimits(
            decoded,
            sharedNodeCounter !== undefined ? { sharedNodeCounter } : undefined,
          );
        }
      }
    }

    const baseCounts = {
      uncachedFormulaCount,
      uncachedFormulaSamples,
      chartCount,
      commentCount,
      threadedCommentCount,
      dataValidationCount,
      conditionalFormattingCount,
      pivotTableCount,
      hasVbaMacros,
      externalLinkCount,
      mergedCellCount,
      pictureCount,
      shapeCount,
      hyperlinkCount,
      hasHiddenRowsOrColumns,
      outOfBoundsRowCount,
      outOfBoundsColCount,
      usesDate1904,
    };
    const { warnings, importWarnings } = buildFidelityWarnings(baseCounts);
    return {
      ...baseCounts,
      warnings,
      importWarnings,
    };
  };

  return { inspectWorksheet, finalize };
};

/**
 * Inspects an already-opened safe `.xlsx` ZIP archive and its parsed worksheet
 * XML trees without re-decompressing worksheets.
 */
export const inspectXlsxFidelityFromParsed = async (
  zip: SafeZipArchive,
  worksheets: ReadonlyArray<ParsedWorksheetForInspection>,
): Promise<XlsxFidelityReport> => {
  const collector = createXlsxFidelityCollector(zip, worksheets.length > 1);
  for (const ws of worksheets) {
    collector.inspectWorksheet(ws.name, ws.doc);
  }
  return await collector.finalize();
};

const parseWorkbookRels = (doc: XmlNode): ReadonlyMap<string, string> => {
  const rels = new Map<string, string>();
  for (const rel of xmlChildren(doc, "Relationship")) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target;
    if (id !== undefined && target !== undefined && rel.attrs.TargetMode !== "External") {
      rels.set(id, target);
    }
  }
  return rels;
};

/**
 * Safely opens an `.xlsx` archive under strict ZIP/XML security limits (enforcing
 * `studioMaxSheets`, a workbook-wide cumulative XML node cap, and full-archive
 * bounded decompression + XXE verification before IronCalc WASM sees any bytes)
 * and returns a complete `XlsxFidelityReport`.
 */
export const inspectXlsxFidelity = async (
  bytes: Uint8Array,
  options?: { readonly zipLimits?: ZipSecurityLimits },
): Promise<XlsxFidelityReport> => {
  const zip = openSafeZip(bytes, options?.zipLimits ?? defaultZipSecurityLimits);
  const workbookEntry = zip.entries.has("xl/workbook.xml") ? "xl/workbook.xml" : null;
  if (workbookEntry === null) {
    throw new OfficeParseError("unsupported_format", "Not a valid .xlsx spreadsheet archive.");
  }

  const sharedNodeCounter: SharedXmlNodeCounter = { count: 0, maxNodes: xlsxMaxTotalXmlNodes };
  const readEntries = new Set<string>();

  readEntries.add(workbookEntry);
  const workbookXml = parseSafeXml(await zip.readEntryText(workbookEntry), { sharedNodeCounter });
  const workbookPr = xmlChild(workbookXml, "workbookPr");
  const usesDate1904 = workbookPr?.attrs.date1904 === "1" || workbookPr?.attrs.date1904 === "true";

  const relsEntry = "xl/_rels/workbook.xml.rels";
  let rels: ReadonlyMap<string, string> = new Map();
  if (zip.entries.has(relsEntry)) {
    readEntries.add(relsEntry);
    rels = parseWorkbookRels(
      parseSafeXml(await zip.readEntryText(relsEntry), { sharedNodeCounter }),
    );
  }

  const sheetsNode = xmlChild(workbookXml, "sheets");
  const sheetNodes = sheetsNode !== undefined ? xmlChildren(sheetsNode, "sheet") : [];
  if (sheetNodes.length === 0) {
    throw new OfficeParseError("unsupported_format", "Workbook contains no worksheets.");
  }
  if (sheetNodes.length > studioMaxSheets) {
    throw new OfficeParseError(
      "unsupported_format",
      `Workbook has ${sheetNodes.length} worksheets, exceeding the maximum of ${studioMaxSheets}.`,
    );
  }

  const collector = createXlsxFidelityCollector(
    zip,
    sheetNodes.length > 1,
    sharedNodeCounter,
    usesDate1904,
  );
  for (let idx = 0; idx < sheetNodes.length; idx += 1) {
    const sheetNode = sheetNodes[idx]!;
    const name = (sheetNode.attrs.name ?? `Sheet ${idx + 1}`).slice(0, 128);
    const relId = xmlNamespacedAttr(sheetNode, "id");
    const target = relId !== undefined ? rels.get(relId) : undefined;
    const resolvedTarget = target !== undefined ? resolveOoxmlTarget(workbookEntry, target) : null;
    if (resolvedTarget === null || !zip.entries.has(resolvedTarget)) {
      continue;
    }
    readEntries.add(resolvedTarget);
    const doc = parseSafeXml(await zip.readEntryText(resolvedTarget), { sharedNodeCounter });
    const { state = "visible" } = sheetNode.attrs;
    collector.inspectWorksheet(name, doc, state !== "visible");
  }

  return await collector.finalize({
    alreadyReadEntries: readEntries,
    verifyRemainingArchiveEntries: true,
  });
};
