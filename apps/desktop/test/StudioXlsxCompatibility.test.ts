import { assert, describe, it } from "@effect/vitest";
import { extractSheetsWorkbookFromEnvelope, type StudioSheetsWorkbook } from "@zeke/shared";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioStore, type StudioStoreError } from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeNodeSheetsWorkerFactory } from "../src/main/studio/studioSheetsEngine.ts";
import { inspectXlsxFidelity } from "../src/office/inspectXlsxFidelity.ts";
import { OfficeParseError, openSafeZip } from "../src/office/ooxmlZip.ts";
import { parseXlsxWorkbook } from "../src/office/parseXlsx.ts";
import { parseSafeXml, xmlChild, xmlChildren } from "../src/office/safeXml.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

interface ZipFixtureEntry {
  readonly name: string;
  readonly content: Uint8Array | string;
  readonly compressedPayload?: Uint8Array;
  readonly forgeUncompressedSize?: number;
}

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = crc32Table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

const compressDeflate = (raw: Uint8Array): Uint8Array => new Uint8Array(deflateRawSync(raw));

const buildTestZip = (files: ReadonlyArray<ZipFixtureEntry>): Uint8Array => {
  const encoder = new TextEncoder();
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const raw = typeof file.content === "string" ? encoder.encode(file.content) : file.content;
    const payload = file.compressedPayload ?? compressDeflate(raw);
    const method = 8;
    const declaredUncompressed = file.forgeUncompressedSize ?? raw.byteLength;
    const checksum = crc32(raw);

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, declaredUncompressed, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, declaredUncompressed, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    offset += localHeader.byteLength + payload.byteLength;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + eocd.byteLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
};

/**
 * Builds a real producer-style OOXML `.xlsx` archive containing:
 * - Multiple worksheets (`Forecast` and `Assumptions`)
 * - Workbook-scoped & sheet-scoped `<definedNames>` (`GrowthRate`, `LocalBonus`)
 * - Uncached formulas (`<f>` without `<v>`): `Forecast!B3` (`=B1*(1+GrowthRate)`)
 *   and `Forecast!B4` (`=SUM(B1,B3)+LocalBonus`)
 * - Frozen top row & custom column widths
 * - Comments (`xl/comments1.xml`) & threaded comments (`xl/threadedComments/threadedComment1.xml`)
 * - Data validation (`<dataValidations>`)
 * - Embedded OOXML chart (`xl/charts/chart1.xml`)
 * - Conditional formatting (`<conditionalFormatting>`)
 * - Pivot table (`xl/pivotTables/pivotTable1.xml`)
 * - VBA macro binary (`xl/vbaProject.bin`)
 * - External link (`xl/externalLinks/externalLink1.xml`)
 * - Merged cell range (`<mergeCells>`)
 */
const buildProducerXlsxFixture = (): Uint8Array =>
  buildTestZip([
    {
      name: "[Content_Types].xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
          <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
          <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
          <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
          <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
          <Override PartName="/xl/comments1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>
          <Override PartName="/xl/threadedComments/threadedComment1.xml" ContentType="application/vnd.ms-excel.threadedcomments+xml"/>
          <Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>
        </Types>`,
    },
    {
      name: "_rels/.rels",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>
            <sheet name="Forecast" sheetId="1" r:id="rId1"/>
            <sheet name="Assumptions" sheetId="2" r:id="rId2"/>
          </sheets>
          <definedNames>
            <definedName name="GrowthRate">Assumptions!$B$1</definedName>
            <definedName name="LocalBonus" localSheetId="0">Forecast!$B$2</definedName>
          </definedNames>
          <calcPr/>
        </workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
          <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
          <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
        </Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6">
          <si><t>Base Revenue</t></si>
          <si><t>Bonus</t></si>
          <si><t>Projected</t></si>
          <si><t>Total Plan</t></si>
          <si><t>Growth Rate</t></si>
          <si><t>Cached Check</t></si>
        </sst>`,
    },
    {
      name: "xl/styles.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <fonts count="2">
            <font><sz val="12"/><name val="Inter"/><family val="2"/><scheme val="minor"/></font>
            <font><b/><sz val="12"/><name val="Inter"/><family val="2"/><scheme val="minor"/></font>
          </fonts>
          <fills count="2">
            <fill><patternFill patternType="none"/></fill>
            <fill><patternFill patternType="gray125"/></fill>
          </fills>
          <borders count="1">
            <border><left/><right/><top/><bottom/><diagonal/></border>
          </borders>
          <cellStyleXfs count="1">
            <xf borderId="0" fillId="0" fontId="0" numFmtId="0"/>
          </cellStyleXfs>
          <cellXfs count="4">
            <xf xfId="0" borderId="0" fillId="0" fontId="0" numFmtId="0"/>
            <xf xfId="0" borderId="0" fillId="0" fontId="1" numFmtId="0" applyFont="1"/>
            <xf xfId="0" borderId="0" fillId="0" fontId="0" numFmtId="7" applyNumberFormat="1"/>
            <xf xfId="0" borderId="0" fillId="0" fontId="0" numFmtId="10" applyNumberFormat="1"/>
          </cellXfs>
          <cellStyles count="1">
            <cellStyle xfId="0" name="normal" builtinId="0"/>
          </cellStyles>
          <dxfs count="0"/>
        </styleSheet>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetViews>
            <sheetView workbookViewId="0" tabSelected="1">
              <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
            </sheetView>
          </sheetViews>
          <cols>
            <col min="1" max="1" width="20" customWidth="1"/>
            <col min="2" max="2" width="16" customWidth="1"/>
          </cols>
          <sheetData>
            <row r="1">
              <c r="A1" t="s" s="1"><v>0</v></c>
              <c r="B1" s="2"><v>1000</v></c>
            </row>
            <row r="2">
              <c r="A2" t="s"><v>1</v></c>
              <c r="B2" s="2"><v>50</v></c>
            </row>
            <row r="3">
              <c r="A3" t="s"><v>2</v></c>
              <c r="B3" s="2"><f>B1*(1+GrowthRate)</f></c>
            </row>
            <row r="4">
              <c r="A4" t="s"><v>3</v></c>
              <c r="B4" s="2"><f>SUM(B1,B3)+LocalBonus</f></c>
            </row>
            <row r="5">
              <c r="A5" t="s"><v>5</v></c>
              <c r="B5" s="2"><f>B1+B2</f><v>1050</v></c>
            </row>
          </sheetData>
          <mergeCells count="1">
            <mergeCell ref="A7:B7"/>
          </mergeCells>
          <conditionalFormatting sqref="B1:B5">
            <cfRule type="cellIs" operator="greaterThan" priority="1"><formula>1000</formula></cfRule>
          </conditionalFormatting>
          <dataValidations count="1">
            <dataValidation type="decimal" operator="greaterThanOrEqual" sqref="B1:B2">
              <formula1>0</formula1>
            </dataValidation>
          </dataValidations>
        </worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="s" s="1"><v>4</v></c>
              <c r="B1" s="3"><v>0.15</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    },
    {
      name: "xl/comments1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <authors><author>Finance</author></authors>
          <commentList>
            <comment ref="B1" authorId="0"><text><t>Baseline Q4 bookings</t></text></comment>
          </commentList>
        </comments>`,
    },
    {
      name: "xl/threadedComments/threadedComment1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments">
          <threadedComment ref="B3" id="{1}"><text>Verify growth assumption</text></threadedComment>
        </ThreadedComments>`,
    },
    {
      name: "xl/charts/chart1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <c:chart><c:plotArea><c:barChart/></c:plotArea></c:chart>
        </c:chartSpace>`,
    },
    {
      name: "xl/pivotTables/pivotTable1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="Pivot1"/>`,
    },
    {
      name: "xl/externalLinks/externalLink1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
    },
    {
      name: "xl/vbaProject.bin",
      content: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    },
  ]);

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("Issue #390 · XLSX and CSV compatibility, immutability, and fidelity disclosures", () => {
  it("flags uncached formulas and explicitly discloses OOXML charts, comments, data validation, pivots, macros, and links on raw .xlsx preview", async () => {
    const fixture = buildProducerXlsxFixture();
    const parsed = await parseXlsxWorkbook(fixture);

    assert.strictEqual(parsed.sheets.length, 2);
    const forecast = parsed.sheets[0]!;
    assert.strictEqual(forecast.name, "Forecast");
    assert.strictEqual(forecast.frozenRows, 1);
    assert.strictEqual(forecast.uncachedFormulaCount, 2);

    const byRef = new Map(forecast.cells.map((c) => [c.ref, c]));
    assert.strictEqual(byRef.get("B1")?.display, "$1,000.00");
    assert.strictEqual(byRef.get("B3")?.formula, "=B1*(1+GrowthRate)");
    assert.strictEqual(byRef.get("B3")?.uncachedFormula, true);
    assert.strictEqual(byRef.get("B3")?.display, "");
    assert.strictEqual(byRef.get("B4")?.formula, "=SUM(B1,B3)+LocalBonus");
    assert.strictEqual(byRef.get("B4")?.uncachedFormula, true);
    assert.strictEqual(byRef.get("B5")?.formula, "=B1+B2");
    assert.strictEqual(byRef.get("B5")?.uncachedFormula, undefined);
    assert.strictEqual(byRef.get("B5")?.display, "$1,050.00");

    assert.strictEqual(parsed.fidelity.uncachedFormulaCount, 2);
    assert.deepStrictEqual(parsed.fidelity.uncachedFormulaSamples, ["Forecast!B3", "Forecast!B4"]);
    assert.strictEqual(parsed.fidelity.chartCount, 1);
    assert.strictEqual(parsed.fidelity.commentCount, 1);
    assert.strictEqual(parsed.fidelity.threadedCommentCount, 1);
    assert.strictEqual(parsed.fidelity.dataValidationCount, 1);
    assert.strictEqual(parsed.fidelity.conditionalFormattingCount, 1);
    assert.strictEqual(parsed.fidelity.pivotTableCount, 1);
    assert.strictEqual(parsed.fidelity.hasVbaMacros, true);
    assert.strictEqual(parsed.fidelity.externalLinkCount, 1);
    assert.strictEqual(parsed.fidelity.mergedCellCount, 1);

    const joined = parsed.warnings.join("\n");
    assert.isTrue(joined.includes("2 formula cells have no cached value"));
    assert.isTrue(joined.includes("Forecast!B3"));
    assert.isTrue(joined.includes("1 embedded OOXML chart"));
    assert.isTrue(joined.includes("2 cell comments (including 1 threaded)"));
    assert.isTrue(joined.includes("1 data validation rule"));
    assert.isTrue(joined.includes("1 conditional formatting rule"));
    assert.isTrue(joined.includes("1 pivot table"));
    assert.isTrue(joined.includes("VBA macros"));
    assert.isTrue(joined.includes("1 external workbook link"));
    assert.isTrue(joined.includes("1 merged cell range"));
  });

  it("rejects zip bombs and XXE payloads in .xlsx inspection and preview parsing", async () => {
    const bombRaw = new Uint8Array(64 * 1024).fill(0x41);
    const bombArchive = buildTestZip([
      {
        name: "xl/workbook.xml",
        content: bombRaw,
        compressedPayload: compressDeflate(bombRaw),
        forgeUncompressedSize: 64,
      },
    ]);
    let bombCode: string | null = null;
    try {
      await inspectXlsxFidelity(bombArchive, {
        zipLimits: {
          maxArchiveBytes: 1024 * 1024,
          maxEntryCount: 64,
          maxEntryUncompressedBytes: 16 * 1024,
          maxTotalUncompressedBytes: 32 * 1024,
        },
      });
    } catch (err) {
      if (err instanceof OfficeParseError) {
        bombCode = err.code;
      }
    }
    assert.strictEqual(bombCode, "uncompressed_cap");

    const xxeArchive = buildTestZip([
      {
        name: "xl/workbook.xml",
        content: `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>`,
      },
    ]);
    let xxeCode: string | null = null;
    try {
      await parseXlsxWorkbook(xxeArchive);
    } catch (err) {
      if (err instanceof OfficeParseError) {
        xxeCode = err.code;
      }
    }
    assert.strictEqual(xxeCode, "xxe_rejected");
  });

  it.effect(
    "imports .xlsx into an editable .sheets.json copy while keeping original .xlsx byte-identical, recalculating uncached formulas, and disclosing all unsupported OOXML features",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const fixtureBytes = buildProducerXlsxFixture();
        const fixtureSha = sha256Hex(fixtureBytes);
        const dropDir = makeTempDir("zeke-xlsx-src-");
        const srcXlsxPath = path.join(dropDir, "Forecast.xlsx");
        writeFileSync(srcXlsxPath, fixtureBytes);

        const result = yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;

          const importedAtts = yield* studio.importAttachments({
            chatId: null,
            filePaths: [srcXlsxPath],
            expectedScope: scopeA,
          });
          assert.isTrue(importedAtts.ok);
          if (!importedAtts.ok) return;
          const originalFileId = importedAtts.data[0]!.fileId!;

          // 1. Raw preview returns exact bytes for the sandboxed Office worker.
          const rawPreview = yield* studio.readLibraryFilePreview({
            fileId: originalFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(rawPreview.ok);
          if (!rawPreview.ok) return;
          assert.strictEqual(sha256Hex(rawPreview.data.bytes), fixtureSha);

          // 2. Import into editable `.sheets.json` copy (original stays untouched!).
          const importedCopy = yield* studio.importSpreadsheetCopy({
            fileId: originalFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(importedCopy.ok);
          if (!importedCopy.ok) return;

          assert.notStrictEqual(importedCopy.data.file.fileId, originalFileId);
          assert.strictEqual(importedCopy.data.file.relativePath, "Forecast.sheets.json");
          assert.strictEqual(importedCopy.data.version.versionNumber, 1);

          // Explicit fidelity disclosures must be returned (never silently dropped!).
          const warningText = importedCopy.data.warnings.join("\n");
          assert.isTrue(warningText.includes("2 formula cells had no cached value"));
          assert.isTrue(warningText.includes("1 embedded OOXML chart"));
          assert.isTrue(warningText.includes("2 cell comments (including 1 threaded)"));
          assert.isTrue(warningText.includes("1 data validation rule"));
          assert.isTrue(warningText.includes("1 conditional formatting rule"));
          assert.isTrue(warningText.includes("1 pivot table"));
          assert.isTrue(warningText.includes("VBA macros"));
          assert.isTrue(warningText.includes("1 external workbook link"));
          assert.isTrue(warningText.includes("1 merged cell range"));

          // 3. Verify original `.xlsx` is 100% immutable (same bytes, still only 1 version).
          const origVersions = yield* studio.listLibraryFileVersions({
            fileId: originalFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(origVersions.ok);
          if (!origVersions.ok) return;
          assert.strictEqual(origVersions.data.length, 1);
          assert.strictEqual(origVersions.data[0]!.sha256, fixtureSha);

          const origFiles = yield* studio.listLibraryFiles({ expectedScope: scopeA });
          assert.isTrue(origFiles.ok);
          if (!origFiles.ok) return;
          const origMeta = origFiles.data.find((f) => f.fileId === originalFileId)!;
          const origOnDisk = readFileSync(path.join(dirs.scopeDir(scopeA), origMeta.storagePath));
          assert.strictEqual(sha256Hex(origOnDisk), fixtureSha);

          // 4. Verify previously uncached formulas evaluated accurately in IronCalc!
          const readDoc = yield* studio.readDocument({
            fileId: importedCopy.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(readDoc.ok);
          if (!readDoc.ok) return;

          const wb = extractSheetsWorkbookFromEnvelope(readDoc.data.document)!;
          assert.strictEqual(wb.sheets.length, 2);
          const forecast = wb.sheets[0]!;
          assert.strictEqual(forecast.name, "Forecast");
          assert.strictEqual(forecast.frozenRows, 1);
          assert.strictEqual(forecast.cells.A1?.style?.bold, true);
          assert.strictEqual(forecast.cells.B1?.value, 1000);
          assert.strictEqual(forecast.cells.B3?.input, "=B1*(1+GrowthRate)");
          assert.strictEqual(forecast.cells.B3?.value, 1150);
          assert.strictEqual(forecast.cells.B4?.input, "=SUM(B1,B3)+LocalBonus");
          assert.strictEqual(forecast.cells.B4?.value, 2200);
          assert.strictEqual(forecast.cells.B5?.value, 1050);
          assert.strictEqual(wb.namedRanges?.length, 2);

          // 5. Importing a second time creates a collision-free copy without overwriting either file.
          const secondCopy = yield* studio.importSpreadsheetCopy({
            fileId: originalFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(secondCopy.ok);
          if (!secondCopy.ok) return;
          assert.strictEqual(secondCopy.data.file.relativePath, "Forecast-copy-2.sheets.json");
          assert.notStrictEqual(secondCopy.data.file.fileId, importedCopy.data.file.fileId);
        }).pipe(Effect.provide(harness.layer));

        return result;
      }),
    { timeout: 20_000 },
  );

  it.effect("puts the sheet in the file's project, wherever the file was moved to", () =>
    Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const projectOf = (name: string) =>
        Effect.map(store.createProject(scopeA, { name }), ({ projectId }) => projectId);
      const launch = yield* projectOf("Launch");
      const rollout = yield* projectOf("Rollout");
      const old = yield* projectOf("Old");
      const { chatId } = yield* store.createChat(scopeA, { title: "Plan", projectId: launch });
      const source = path.join(makeTempDir("zeke-csv-src-"), "Sales.csv");
      writeFileSync(source, "Region,Amount\nNorth,420\n");
      const added = yield* studio.importAttachments({
        chatId,
        filePaths: [source],
        expectedScope: scopeA,
      });
      if (!added.ok) return assert.fail(added.message);
      const fileId = added.data[0]!.fileId!;
      const makeSheet = Effect.gen(function* () {
        const made = yield* studio.importSpreadsheetCopy({ fileId, expectedScope: scopeA });
        if (!made.ok) return assert.fail(made.message);
        assert.strictEqual(made.data.file.sourceChatId, chatId);
        return made.data.file.projectId;
      });
      for (const projectId of [launch, rollout, null]) {
        yield* store.moveLibraryFileToProject(scopeA, fileId, projectId);
        assert.strictEqual(yield* makeSheet, projectId);
      }
      // Its project was archived since: the sheet is still made, with its thread.
      yield* store.moveLibraryFileToProject(scopeA, fileId, old);
      yield* store.archiveProject(scopeA, old);
      return assert.strictEqual(yield* makeSheet, launch);
    }).pipe(Effect.provide(makeStudioHarness().layer)),
  );

  it.effect("goes by where the file is once it is converted, and copies no deleted one", () => {
    const startWorker = makeNodeSheetsWorkerFactory();
    let meanwhile: (() => void) | null = null;
    const harness = makeStudioHarness({
      sheetsWorkerFactory: () => {
        const worker = startWorker();
        return {
          ...worker,
          send: (message) => {
            meanwhile?.();
            worker.send(message);
          },
        };
      },
    });
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const launch = yield* store.createProject(scopeA, { name: "Launch" });
      const rollout = yield* store.createProject(scopeA, { name: "Rollout" });
      const { projectId } = launch;
      const { chatId } = yield* store.createChat(scopeA, { title: "Plan", projectId });
      const source = path.join(makeTempDir("zeke-csv-src-"), "Sales.csv");
      writeFileSync(source, "Region,Amount\nNorth,420\n");
      const added = yield* studio.importAttachments({
        chatId,
        filePaths: [source],
        expectedScope: scopeA,
      });
      if (!added.ok) return assert.fail(added.message);
      const fileId = added.data[0]!.fileId!;
      const makeSheetWhile = (change: Effect.Effect<unknown, StudioStoreError>) =>
        Effect.gen(function* () {
          let isChanged = false;
          meanwhile = () => {
            if (isChanged) return;
            isChanged = true;
            Effect.runSync(change);
          };
          const made = yield* studio.importSpreadsheetCopy({ fileId, expectedScope: scopeA });
          assert.isTrue(isChanged);
          return made;
        });
      const moved = yield* makeSheetWhile(
        store.moveLibraryFileToProject(scopeA, fileId, rollout.projectId),
      );
      assert.isTrue(moved.ok && moved.data.file.projectId === rollout.projectId);
      const deleted = yield* makeSheetWhile(store.deleteLibraryFile(scopeA, fileId));
      return assert.isTrue(!deleted.ok && deleted.error === "not_found");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "imports .csv safely without executing leading '=' formulas and preserves the original .csv untouched",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const csvBytes = new TextEncoder().encode(
          'ID,Label,FormulaAttempt,Amount\r\n00123,"North, US",=1+1,420.5\r\n',
        );
        const csvSha = sha256Hex(csvBytes);
        const dropDir = makeTempDir("zeke-csv-src-");
        const srcCsvPath = path.join(dropDir, "Sales.csv");
        writeFileSync(srcCsvPath, csvBytes);

        return yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;

          const importedAtts = yield* studio.importAttachments({
            chatId: null,
            filePaths: [srcCsvPath],
            expectedScope: scopeA,
          });
          assert.isTrue(importedAtts.ok);
          if (!importedAtts.ok) return;
          const csvFileId = importedAtts.data[0]!.fileId!;

          const copy = yield* studio.importSpreadsheetCopy({
            fileId: csvFileId,
            expectedScope: scopeA,
          });
          assert.isTrue(copy.ok);
          if (!copy.ok) return;
          assert.strictEqual(copy.data.file.relativePath, "Sales.sheets.json");
          assert.isTrue(
            copy.data.warnings.some((w) => w.includes("with a formula prefix as literal text")),
          );

          // Original `.csv` remains byte-identical.
          const files = yield* studio.listLibraryFiles({ expectedScope: scopeA });
          assert.isTrue(files.ok);
          if (!files.ok) return;
          const origMeta = files.data.find((f) => f.fileId === csvFileId)!;
          assert.strictEqual(
            sha256Hex(readFileSync(path.join(dirs.scopeDir(scopeA), origMeta.storagePath))),
            csvSha,
          );

          const doc = yield* studio.readDocument({
            fileId: copy.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(doc.ok);
          if (!doc.ok) return;
          const wb = extractSheetsWorkbookFromEnvelope(doc.data.document)!;
          const sheet = wb.sheets[0]!;
          assert.strictEqual(sheet.cells.A2?.value, "00123");
          assert.strictEqual(sheet.cells.A2?.formatted, "00123");
          assert.strictEqual(sheet.cells.B2?.value, "North, US");
          // Leading `=1+1` stayed literal text and NEVER evaluated to 2!
          assert.strictEqual(sheet.cells.C2?.value, "=1+1");
          assert.strictEqual(sheet.cells.C2?.formatted, "=1+1");
          assert.strictEqual(sheet.cells.D2?.value, 420.5);
        }).pipe(Effect.provide(harness.layer));
      }),
    { timeout: 20_000 },
  );

  it.effect(
    "round-trips native .sheets.json -> .xlsx export -> re-import with exact formulas, named ranges, styles, and Studio-chart disclosure, and exports single-sheet .csv with explicit disclosures",
    () =>
      Effect.gen(function* () {
        const outDir = makeTempDir("zeke-sheets-export-out-");
        let nextSaveDest: string | null = null;
        const harness = makeStudioHarness({
          pickSavePath: (defaultName) =>
            Effect.succeed(nextSaveDest ?? path.join(outDir, defaultName)),
        });

        const initialWorkbook: StudioSheetsWorkbook = {
          schemaVersion: 1,
          sheets: [
            {
              sheetId: "sheet-summary",
              name: "Summary",
              index: 0,
              frozenRows: 1,
              frozenCols: 1,
              columnWidths: { "2": 160 },
              rowHeights: { "1": 34 },
              cells: {
                A1: {
                  input: "Metric",
                  style: { bold: true, align: "center", textColor: "#112233", bgColor: "#E2E8F0" },
                },
                B1: { input: "Amount", style: { bold: true, italic: true } },
                A2: { input: "Revenue" },
                B2: { input: "2000", numberFormat: "$#,##0.00" },
                A3: { input: "Tax Due" },
                B3: { input: "=B2*TaxRate", numberFormat: "$#,##0.00" },
                A4: { input: "Net Profit" },
                B4: { input: "=B2-B3", numberFormat: "$#,##0.00" },
              },
            },
            {
              sheetId: "sheet-inputs",
              name: "Inputs",
              index: 1,
              cells: {
                A1: { input: "Tax Rate" },
                B1: { input: "0.25", numberFormat: "0.00%" },
              },
            },
          ],
          namedRanges: [{ name: "TaxRate", formula: "Inputs!$B$1" }],
          charts: [
            {
              id: "chart-rev",
              sheetId: "sheet-summary",
              kind: "column",
              title: "Summary Breakdown",
              categoriesRange: "A2:A4",
              seriesRanges: [{ id: "amt", name: "Amount", range: "B2:B4" }],
            },
          ],
        };

        return yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "Financial Plan",
            initialBody: { workbook: initialWorkbook },
            expectedScope: scopeA,
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const sheetFileId = created.data.file.fileId;

          // 1. Export to `.xlsx` via `exportDocument` and inspect real OOXML bytes.
          const xlsxExport = yield* studio.exportDocument({
            fileId: sheetFileId,
            format: "xlsx",
            expectedScope: scopeA,
          });
          assert.isTrue(xlsxExport.ok);
          if (!xlsxExport.ok) return;
          assert.strictEqual(xlsxExport.data.format, "xlsx");
          assert.strictEqual(xlsxExport.data.fileName, "Financial Plan.xlsx");
          assert.strictEqual(xlsxExport.data.encoding, "base64");
          assert.isTrue(
            (xlsxExport.data.warnings ?? []).some((w) =>
              w.includes("1 Studio-native chart cannot be embedded as OOXML charts"),
            ),
          );

          const exportedXlsxBytes = new Uint8Array(
            Buffer.from(xlsxExport.data.contentBase64!, "base64"),
          );
          // Inspect exported OOXML directly: cached `<v>` values and `<definedNames>` present!
          const zip = openSafeZip(exportedXlsxBytes);
          const wbXml = parseSafeXml(
            yield* Effect.promise(() => zip.readEntryText("xl/workbook.xml")),
          );
          const definedNamesNode = xmlChild(wbXml, "definedNames");
          assert.isDefined(definedNamesNode);
          assert.strictEqual(xmlChildren(definedNamesNode, "definedName").length, 1);

          const parsedExport = yield* Effect.promise(() => parseXlsxWorkbook(exportedXlsxBytes));
          assert.strictEqual(parsedExport.fidelity.uncachedFormulaCount, 0);
          const exportedSummary = parsedExport.sheets[0]!;
          assert.strictEqual(exportedSummary.name, "Summary");
          assert.strictEqual(exportedSummary.frozenRows, 1);
          assert.strictEqual(exportedSummary.frozenCols, 1);
          assert.strictEqual(exportedSummary.cells.find((c) => c.ref === "B3")?.display, "$500.00");
          assert.strictEqual(
            exportedSummary.cells.find((c) => c.ref === "B4")?.display,
            "$1,500.00",
          );

          // 2. Save `.xlsx` to disk via `saveDocumentExport`, re-attach and re-import to verify full round-trip!
          const savedXlsxPath = path.join(outDir, "Financial Plan.xlsx");
          nextSaveDest = savedXlsxPath;
          const savedXlsx = yield* studio.saveDocumentExport({
            fileId: sheetFileId,
            format: "xlsx",
            expectedScope: scopeA,
          });
          assert.isTrue(savedXlsx.ok);
          if (!savedXlsx.ok) return;
          assert.strictEqual(savedXlsx.data.saved, true);
          assert.isTrue(
            (savedXlsx.data.warnings ?? []).some((w) => w.includes("Studio-native chart")),
          );

          const reattached = yield* studio.importAttachments({
            chatId: null,
            filePaths: [savedXlsxPath],
            expectedScope: scopeA,
          });
          assert.isTrue(reattached.ok);
          if (!reattached.ok) return;
          const reimported = yield* studio.importSpreadsheetCopy({
            fileId: reattached.data[0]!.fileId!,
            expectedScope: scopeA,
          });
          assert.isTrue(reimported.ok);
          if (!reimported.ok) return;

          const reimportedDoc = yield* studio.readDocument({
            fileId: reimported.data.file.fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(reimportedDoc.ok);
          if (!reimportedDoc.ok) return;
          const roundTripWb = extractSheetsWorkbookFromEnvelope(reimportedDoc.data.document)!;
          assert.strictEqual(roundTripWb.sheets.length, 2);
          assert.strictEqual(roundTripWb.namedRanges?.length, 1);
          assert.strictEqual(roundTripWb.namedRanges?.[0]?.name, "TaxRate");
          assert.strictEqual(roundTripWb.sheets[0]!.frozenRows, 1);
          assert.strictEqual(roundTripWb.sheets[0]!.frozenCols, 1);
          assert.strictEqual(roundTripWb.sheets[0]!.cells.A1?.style?.bold, true);
          assert.strictEqual(roundTripWb.sheets[0]!.cells.A1?.style?.align, "center");
          assert.strictEqual(roundTripWb.sheets[0]!.cells.A1?.style?.textColor, "#112233");
          assert.strictEqual(roundTripWb.sheets[0]!.cells.A1?.style?.bgColor, "#E2E8F0");
          assert.strictEqual(roundTripWb.sheets[0]!.cells.B3?.input, "=B2*TaxRate");
          assert.strictEqual(roundTripWb.sheets[0]!.cells.B3?.value, 500);
          assert.strictEqual(roundTripWb.sheets[0]!.cells.B4?.input, "=B2-B3");
          assert.strictEqual(roundTripWb.sheets[0]!.cells.B4?.value, 1500);

          // 3. Export `.csv` (default sheet 0 AND explicit sheet 2) and verify single-sheet disclosures!
          const csvDefault = yield* studio.exportDocument({
            fileId: sheetFileId,
            format: "csv",
            expectedScope: scopeA,
          });
          assert.isTrue(csvDefault.ok);
          if (!csvDefault.ok) return;
          assert.strictEqual(csvDefault.data.fileName, "Financial Plan - Summary.csv");
          assert.strictEqual(
            csvDefault.data.contentUtf8,
            'Metric,Amount\r\nRevenue,"$2,000.00"\r\nTax Due,$500.00\r\nNet Profit,"$1,500.00"',
          );
          assert.isTrue(
            (csvDefault.data.warnings ?? []).some(
              (w) =>
                w.includes('Exported "Summary" only') &&
                w.includes("1 other sheet was not included"),
            ),
          );

          const csvInputs = yield* studio.exportDocument({
            fileId: sheetFileId,
            format: "csv",
            sheetId: "sheet-inputs",
            expectedScope: scopeA,
          });
          assert.isTrue(csvInputs.ok);
          if (!csvInputs.ok) return;
          assert.strictEqual(csvInputs.data.fileName, "Financial Plan - Inputs.csv");
          assert.strictEqual(csvInputs.data.contentUtf8, "Tax Rate,25.00%");

          const csvBadSheet = yield* studio.exportDocument({
            fileId: sheetFileId,
            format: "csv",
            sheetId: "sheet-does-not-exist",
            expectedScope: scopeA,
          });
          assert.isFalse(csvBadSheet.ok);
          if (!csvBadSheet.ok) {
            assert.strictEqual(csvBadSheet.error, "not_found");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
    { timeout: 20_000 },
  );
});
