import { extractSheetsWorkbookFromEnvelope, type StudioSheetsWorkbook } from "@zeke/shared";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach } from "vitest";
import { inspectXlsxFidelity } from "../src/office/inspectXlsxFidelity.ts";
import { defaultZipSecurityLimits, OfficeParseError } from "../src/office/ooxmlZip.ts";
import { parseXlsxWorkbook } from "../src/office/parseXlsx.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Security & edge-case regression suite for PR 18 (#390 · XLSX & CSV compatibility):
 * - Cached empty-string formulas (`=IF(1=1,"","no")`) are NOT falsely flagged uncached.
 * - Uncached boolean/error formulas (`t="b"`/`t="e"` without `<v>`) ARE flagged uncached.
 * - Excel 2013+ chart companion parts (`style1.xml`, `colors1.xml`) are NOT triple-counted,
 *   and `x14:conditionalFormattings` inside `<extLst>` IS detected.
 * - Forged-header zip bombs and XXE inside `xl/sharedStrings.xml` and `xl/comments1.xml`
 *   are rejected BEFORE IronCalc WASM ever sees the bytes.
 * - Literal `.xlsx` string cells (`"=1+1"`, `"00123"`, `"TRUE"`, `"'foo"`) stay literal text.
 * - `#REF!` / multi-area `_xlnm.Print_Area` defined names & sheet names needing sanitization
 *   (`A:B`) import cleanly with cross-sheet formulas intact and skipped-name disclosure.
 */

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = crc32Table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

interface ZipPart {
  readonly name: string;
  readonly data: Uint8Array;
  readonly compress?: boolean;
  readonly forgeDeclaredSize?: number;
}

const buildZip = (parts: ReadonlyArray<ZipPart>): Uint8Array => {
  const enc = new TextEncoder();
  const locals: Array<Uint8Array> = [];
  const centrals: Array<Uint8Array> = [];
  let offset = 0;

  for (const part of parts) {
    const nameBytes = enc.encode(part.name);
    const method = part.compress ? 8 : 0;
    const payload = part.compress ? deflateRawSync(part.data) : part.data;
    const checksum = crc32(part.data);
    const declaredSize = part.forgeDeclaredSize ?? part.data.length;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, declaredSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, declaredSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((acc, c) => acc + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, parts.length, true);
  ev.setUint16(10, parts.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + eocd.length);
  let cursor = 0;
  for (const l of locals) {
    out.set(l, cursor);
    cursor += l.length;
  }
  for (const c of centrals) {
    out.set(c, cursor);
    cursor += c.length;
  }
  out.set(eocd, cursor);
  return out;
};

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

const minimalStylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

describe("Studio XLSX security & fidelity hardening (PR 18)", () => {
  it("distinguishes cached empty-string formulas from uncached boolean/error formulas and counts Excel 2013+ chart & x14 CF accurately", async () => {
    const xlsx = buildZip([
      {
        name: "xl/workbook.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
        ),
      },
      { name: "xl/styles.xml", data: utf8(minimalStylesXml) },
      {
        name: "xl/worksheets/sheet1.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="str"><f>IF(1=1,"","no")</f><v></v></c>
      <c r="B1" t="b"><f>1=1</f></c>
      <c r="C1" t="e"><f>1/0</f></c>
    </row>
  </sheetData>
  <extLst>
    <ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}">
      <x14:conditionalFormattings>
        <x14:conditionalFormatting>
          <x14:cfRule type="dataBar"/>
        </x14:conditionalFormatting>
      </x14:conditionalFormattings>
    </ext>
  </extLst>
</worksheet>`,
        ),
      },
      // Excel 2013+ chart with companion style1.xml and colors1.xml — must count as 1 chart, not 3.
      { name: "xl/charts/chart1.xml", data: utf8("<chartSpace/>") },
      { name: "xl/charts/style1.xml", data: utf8("<chartStyle/>") },
      { name: "xl/charts/colors1.xml", data: utf8("<colorStyle/>") },
    ]);

    const parsed = await parseXlsxWorkbook(xlsx);
    const sheet = parsed.sheets[0]!;
    const cellA1 = sheet.cells.find((c) => c.ref === "A1")!;
    const cellB1 = sheet.cells.find((c) => c.ref === "B1")!;
    const cellC1 = sheet.cells.find((c) => c.ref === "C1")!;

    assert.strictEqual(cellA1.uncachedFormula, undefined);
    assert.strictEqual(cellA1.kind, "string");
    assert.strictEqual(cellA1.display, "");

    assert.strictEqual(cellB1.uncachedFormula, true);
    assert.strictEqual(cellB1.display, "");
    assert.strictEqual(cellC1.uncachedFormula, true);
    assert.strictEqual(cellC1.display, "");

    assert.strictEqual(parsed.fidelity.uncachedFormulaCount, 2);
    assert.strictEqual(parsed.fidelity.chartCount, 1);
    assert.strictEqual(parsed.fidelity.conditionalFormattingCount, 1);
  });

  it("rejects forged-header zip bombs and XXE inside unread xl/sharedStrings.xml and xl/comments1.xml before IronCalc runs", async () => {
    const baseParts: ReadonlyArray<ZipPart> = [
      {
        name: "xl/workbook.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
        ),
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`,
        ),
      },
    ];

    // Vector 1: Forged declaredUncompressedSize on unread xl/sharedStrings.xml
    const bombXlsx = buildZip([
      ...baseParts,
      {
        name: "xl/sharedStrings.xml",
        data: new Uint8Array(1_000_000).fill(0x41),
        compress: true,
        forgeDeclaredSize: 32,
      },
    ]);
    let bombErr: unknown = null;
    try {
      await inspectXlsxFidelity(bombXlsx, {
        zipLimits: {
          ...defaultZipSecurityLimits,
          maxEntryUncompressedBytes: 64 * 1024,
          maxTotalUncompressedBytes: 128 * 1024,
        },
      });
    } catch (err) {
      bombErr = err;
    }
    assert.isTrue(bombErr instanceof OfficeParseError && bombErr.code === "uncompressed_cap");

    // Vector 2: XXE payload inside xl/comments1.xml must NEVER be swallowed by comment catch.
    const xxeCommentXlsx = buildZip([
      ...baseParts,
      {
        name: "xl/comments1.xml",
        data: utf8(
          `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><comments/>`,
        ),
      },
    ]);
    let commentErr: unknown = null;
    try {
      await inspectXlsxFidelity(xxeCommentXlsx);
    } catch (err) {
      commentErr = err;
    }
    assert.isTrue(commentErr instanceof OfficeParseError && commentErr.code === "xxe_rejected");
  });

  it.effect(
    "preserves literal .xlsx string cells (=1+1, 00123, TRUE, 'foo), handles #REF!/multi-area defined names, and rewrites sanitized sheet names",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;

          const xlsxBytes = buildZip([
            {
              name: "[Content_Types].xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
              ),
            },
            {
              name: "_rels/.rels",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
              ),
            },
            {
              name: "xl/workbook.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Data:2026" sheetId="2" r:id="rId2"/>
  </sheets>
  <definedNames>
    <definedName name="GoodRef">'Data:2026'!$A$1</definedName>
    <definedName name="BrokenRef">#REF!</definedName>
    <definedName name="_xlnm.Print_Area" localSheetId="0">Summary!$A$1:$B$2,Summary!$D$1:$E$2</definedName>
  </definedNames>
</workbook>`,
              ),
            },
            {
              name: "xl/_rels/workbook.xml.rels",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
              ),
            },
            { name: "xl/styles.xml", data: utf8(minimalStylesXml) },
            {
              name: "xl/sharedStrings.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>=1+1</t></si>
  <si><t>00123</t></si>
  <si><t>TRUE</t></si>
  <si><t>'foo</t></si>
</sst>`,
              ),
            },
            {
              name: "xl/worksheets/sheet1.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1"><f>'Data:2026'!A1*2</f></c>
      <c r="F1"><f>GoodRef+5</f></c>
    </row>
  </sheetData>
</worksheet>`,
              ),
            },
            {
              name: "xl/worksheets/sheet2.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1"><v>21</v></c></row>
  </sheetData>
</worksheet>`,
              ),
            },
          ]);

          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeke-xlsx-harden-"));
          const srcPath = path.join(tmpDir, "EdgeCases.xlsx");
          fs.writeFileSync(srcPath, xlsxBytes);
          try {
            const attached = yield* studio.importAttachments({
              chatId: null,
              filePaths: [srcPath],
              expectedScope: scopeA,
            });
            assert.isTrue(attached.ok);
            if (!attached.ok) return;

            const imported = yield* studio.importSpreadsheetCopy({
              fileId: attached.data[0]!.fileId!,
              expectedScope: scopeA,
            });
            assert.isTrue(imported.ok);
            if (!imported.ok) return;

            assert.isTrue(
              imported.data.warnings.some((w) => w.includes("built-in or unsupported defined")),
              `Expected skipped defined-name warning, got: ${JSON.stringify(imported.data.warnings)}`,
            );
            assert.isTrue(
              imported.data.warnings.some((w) => w.includes("Normalized 1 worksheet name")),
            );

            const docRes = yield* studio.readDocument({
              fileId: imported.data.file.fileId,
              expectedScope: scopeA,
            });
            assert.isTrue(docRes.ok);
            if (!docRes.ok) return;
            const wb = extractSheetsWorkbookFromEnvelope(docRes.data.document)!;
            const summary = wb.sheets[0]!;
            assert.strictEqual(wb.sheets[1]!.name, "Data 2026");

            // All four literal string cells must remain literal strings, never coerced or executed!
            assert.strictEqual(summary.cells.A1?.value, "=1+1");
            assert.strictEqual(summary.cells.A1?.formatted, "=1+1");
            assert.strictEqual(summary.cells.B1?.value, "00123");
            assert.strictEqual(summary.cells.B1?.formatted, "00123");
            assert.strictEqual(summary.cells.C1?.value, "TRUE");
            assert.strictEqual(summary.cells.C1?.formatted, "TRUE");
            assert.strictEqual(summary.cells.D1?.value, "'foo");
            assert.strictEqual(summary.cells.D1?.formatted, "'foo");

            // Cross-sheet formula & valid named range survive sheet-name sanitization intact!
            assert.strictEqual(summary.cells.E1?.value, 42);
            assert.strictEqual(summary.cells.F1?.value, 26);
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }).pipe(Effect.provide(harness.layer));
      }),
    { timeout: 20_000 },
  );

  it("handles Excel 1900 early date serials (1, 59, 60, 61), enforces expanded-text caps, and counts sharedStrings XML nodes", async () => {
    const dateStylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

    const earlyDatesXlsx = buildZip([
      {
        name: "xl/workbook.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        ),
      },
      { name: "xl/styles.xml", data: utf8(dateStylesXml) },
      {
        name: "xl/worksheets/sheet1.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1" s="1"><v>59</v></c><c r="C1" s="1"><v>60</v></c><c r="D1" s="1"><v>61</v></c></row></sheetData></worksheet>`,
        ),
      },
    ]);
    const parsedDates = await parseXlsxWorkbook(earlyDatesXlsx);
    const byRef = new Map(parsedDates.sheets[0]!.cells.map((c) => [c.ref, c.display]));
    assert.strictEqual(byRef.get("A1"), "1900-01-01");
    assert.strictEqual(byRef.get("B1"), "1900-02-28");
    assert.strictEqual(byRef.get("C1"), "1900-02-29");
    assert.strictEqual(byRef.get("D1"), "1900-03-01");

    // Repeated 8192-char shared string x 600 cells (>4M chars) must reject BEFORE postMessage.
    const bigString = "A".repeat(8_192);
    const cellRows = Array.from(
      { length: 600 },
      (_, idx) => `<row r="${idx + 1}"><c r="A${idx + 1}" t="s"><v>0</v></c></row>`,
    ).join("");
    const expandedXlsx = buildZip([
      {
        name: "xl/workbook.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        ),
      },
      {
        name: "xl/sharedStrings.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>${bigString}</t></si></sst>`,
        ),
        compress: true,
      },
      { name: "xl/styles.xml", data: utf8(minimalStylesXml) },
      {
        name: "xl/worksheets/sheet1.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${cellRows}</sheetData></worksheet>`,
        ),
        compress: true,
      },
    ]);
    let expandedErr: unknown = null;
    try {
      await parseXlsxWorkbook(expandedXlsx);
    } catch (err) {
      expandedErr = err;
    }
    assert.isTrue(
      expandedErr instanceof OfficeParseError && expandedErr.code === "uncompressed_cap",
    );

    // Cumulative XML node cap across 2 sheets + xl/sharedStrings.xml must reject in inspectXlsxFidelity!
    const manyRows = Array.from({ length: 160_000 }, (_, i) => `<row r="${i + 1}"/>`).join("");
    const manyStrings = Array.from({ length: 100_000 }, () => "<si><t>a</t></si>").join("");
    const nodeFloodXlsx = buildZip([
      {
        name: "xl/workbook.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/><sheet name="S2" sheetId="2" r:id="rId2"/></sheets></workbook>`,
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
        ),
      },
      {
        name: "xl/sharedStrings.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${manyStrings}</sst>`,
        ),
        compress: true,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${manyRows}</sheetData></worksheet>`,
        ),
        compress: true,
      },
      {
        name: "xl/worksheets/sheet2.xml",
        data: utf8(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${manyRows}</sheetData></worksheet>`,
        ),
        compress: true,
      },
    ]);
    let floodErr: unknown = null;
    try {
      await inspectXlsxFidelity(nodeFloodXlsx);
    } catch (err) {
      floodErr = err;
    }
    assert.isTrue(floodErr instanceof OfficeParseError && floodErr.code === "malformed_xml");
  });

  it.effect(
    "preserves numeric date/time serials on XLSX import, rejects 1904 date workbooks, recalculates externally edited sheets, invalidates deleted sheet refs, and resets snapshot formats",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;

          // 1. Numeric date (44927.5 with mm-dd-yy) & time (0.5 with h:mm) preserve serials across import -> create -> export!
          const dateTimeStyles = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="yyyy"/>
    <numFmt numFmtId="165" formatCode="&quot;=&quot;yyyy"/>
  </numFmts>
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="20" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
          const dateTimeXlsx = buildZip([
            {
              name: "[Content_Types].xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
              ),
            },
            {
              name: "_rels/.rels",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
              ),
            },
            {
              name: "xl/workbook.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Times" sheetId="1" r:id="rId1"/></sheets></workbook>`,
              ),
            },
            {
              name: "xl/_rels/workbook.xml.rels",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
              ),
            },
            { name: "xl/styles.xml", data: utf8(dateTimeStyles) },
            {
              name: "xl/worksheets/sheet1.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>44927.5</v></c><c r="B1"><f>HOUR(A1)</f></c><c r="C1" s="2"><v>0.5</v></c><c r="D1"><f>SUM(C1:C1)</f></c><c r="E1"><f>ISNUMBER(C1)</f></c><c r="F1" s="3"><v>44927.5</v></c><c r="G1"><f>YEAR(F1)</f></c><c r="H1" s="4"><v>44927.5</v></c><c r="I1"><f>YEAR(H1)</f></c></row></sheetData></worksheet>`,
              ),
            },
          ]);

          const date1904Xlsx = buildZip([
            {
              name: "xl/workbook.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1"/><sheets><sheet name="Legacy" sheetId="1" r:id="rId1"/></sheets></workbook>`,
              ),
            },
            {
              name: "xl/_rels/workbook.xml.rels",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
              ),
            },
            { name: "xl/styles.xml", data: utf8(dateTimeStyles) },
            {
              name: "xl/worksheets/sheet1.xml",
              data: utf8(
                `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>44000</v></c></row></sheetData></worksheet>`,
              ),
            },
          ]);

          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeke-xlsx-stage-e-"));
          const dtPath = path.join(tmpDir, "DateTimes.xlsx");
          const legacyPath = path.join(tmpDir, "Date1904.xlsx");
          fs.writeFileSync(dtPath, dateTimeXlsx);
          fs.writeFileSync(legacyPath, date1904Xlsx);
          try {
            const attached = yield* studio.importAttachments({
              chatId: null,
              filePaths: [dtPath, legacyPath],
              expectedScope: scopeA,
            });
            assert.isTrue(attached.ok);
            if (!attached.ok) return;

            const dtImport = yield* studio.importSpreadsheetCopy({
              fileId: attached.data[0]!.fileId!,
              expectedScope: scopeA,
            });
            assert.isTrue(dtImport.ok);
            if (!dtImport.ok) return;
            const dtDoc = yield* studio.readDocument({
              fileId: dtImport.data.file.fileId,
              expectedScope: scopeA,
            });
            assert.isTrue(dtDoc.ok);
            if (!dtDoc.ok) return;
            const dtWb = extractSheetsWorkbookFromEnvelope(dtDoc.data.document)!;
            assert.strictEqual(dtWb.sheets[0]!.cells.A1?.value, 44927.5);
            assert.strictEqual(dtWb.sheets[0]!.cells.B1?.value, 12);
            assert.strictEqual(dtWb.sheets[0]!.cells.C1?.value, 0.5);
            assert.strictEqual(dtWb.sheets[0]!.cells.D1?.value, 0.5);
            assert.strictEqual(dtWb.sheets[0]!.cells.E1?.value, true);
            assert.strictEqual(dtWb.sheets[0]!.cells.F1?.value, 44927.5);
            assert.strictEqual(dtWb.sheets[0]!.cells.F1?.formatted, "2023");
            assert.strictEqual(dtWb.sheets[0]!.cells.G1?.value, 2023);
            assert.strictEqual(dtWb.sheets[0]!.cells.H1?.value, 44927.5);
            assert.strictEqual(dtWb.sheets[0]!.cells.H1?.formatted, "=2023");
            assert.strictEqual(dtWb.sheets[0]!.cells.I1?.value, 2023);

            // 2. 1904 workbook must be rejected cleanly with explicit explanation.
            const legacyImport = yield* studio.importSpreadsheetCopy({
              fileId: attached.data[1]!.fileId!,
              expectedScope: scopeA,
            });
            assert.isFalse(legacyImport.ok);
            if (!legacyImport.ok) {
              assert.isTrue(legacyImport.message.includes("1904 date system"));
            }

            // 3. External JSON edit to a native `.sheets.json` recalculates on preview & CSV export!
            const baseWb: StudioSheetsWorkbook = {
              schemaVersion: 1,
              sheets: [
                {
                  sheetId: "s1",
                  name: "Sheet1",
                  index: 0,
                  cells: {
                    A1: { input: "10" },
                    B1: { input: "=A1*2" },
                    C1: { input: "50%" },
                    D1: { input: "=Sheet2!A1*2" },
                    E1: { input: "+Sheet2!A1" },
                    F1: { input: "-Sheet2!A1" },
                    G1: { input: "='Sheet2' !A1" },
                  },
                },
                {
                  sheetId: "s2",
                  name: "Sheet2",
                  index: 1,
                  cells: { A1: { input: "42" } },
                },
              ],
              charts: [],
            };
            const created = yield* studio.createDocument({
              kind: "sheets",
              title: "LiveCalc",
              initialBody: { workbook: baseWb },
              expectedScope: scopeA,
            });
            assert.isTrue(created.ok);
            if (!created.ok) return;

            // Replace `50%` with `2` via snapshot fast-path -> must display `"2"`, not `"200%"`!
            const pctPatch = yield* studio.patchDocument({
              fileId: created.data.file.fileId,
              expectedBaseVersionId: created.data.version.versionId,
              ops: [
                {
                  op: "replace_body",
                  body: {
                    sheetOps: [{ op: "set_cells", sheetId: "s1", cells: { C1: { input: "2" } } }],
                  },
                },
              ],
              expectedScope: scopeA,
            });
            assert.isTrue(pctPatch.ok);
            if (!pctPatch.ok) return;
            const afterPct = extractSheetsWorkbookFromEnvelope(pctPatch.data.document)!;
            assert.strictEqual(afterPct.sheets[0]!.cells.C1?.formatted, "2");

            // Delete Sheet2 -> add new Sheet2 with A1=8 -> Sheet1!D1 MUST stay `#REF!`, NOT `16`!
            const delPatch = yield* studio.patchDocument({
              fileId: created.data.file.fileId,
              expectedBaseVersionId: pctPatch.data.version.versionId,
              ops: [
                {
                  op: "replace_body",
                  body: {
                    sheetOps: [
                      { op: "delete_sheet", sheetId: "s2" },
                      { op: "add_sheet", sheetId: "s2-new", name: "Sheet2" },
                      { op: "set_cells", sheetId: "s2-new", cells: { A1: { input: "8" } } },
                    ],
                  },
                },
              ],
              expectedScope: scopeA,
            });
            assert.isTrue(delPatch.ok);
            if (!delPatch.ok) return;
            const afterDel = extractSheetsWorkbookFromEnvelope(delPatch.data.document)!;
            assert.strictEqual(afterDel.sheets[0]!.cells.D1?.input, "=#REF!*2");
            assert.strictEqual(afterDel.sheets[0]!.cells.D1?.error, "#REF!");
            assert.strictEqual(afterDel.sheets[0]!.cells.E1?.input, "+#REF!");
            assert.strictEqual(afterDel.sheets[0]!.cells.E1?.error, "#REF!");
            assert.strictEqual(afterDel.sheets[0]!.cells.F1?.input, "-#REF!");
            assert.strictEqual(afterDel.sheets[0]!.cells.F1?.error, "#REF!");
            assert.strictEqual(afterDel.sheets[0]!.cells.G1?.input, "=#REF!");
            assert.strictEqual(afterDel.sheets[0]!.cells.G1?.error, "#REF!");

            // Externally mutate A1.input from "10" -> "100" on disk while keeping stale value/formatted!
            const livePath = path.join(dirs.scopeDir(scopeA), created.data.file.storagePath);
            const rawDiskText = fs.readFileSync(livePath, "utf8");
            const mutatedDiskText = rawDiskText.replace('"input":"10"', '"input":"100"');
            assert.notStrictEqual(mutatedDiskText, rawDiskText);
            fs.writeFileSync(livePath, mutatedDiskText, "utf8");

            const previewAfterExt = yield* studio.readLibraryFilePreview({
              fileId: created.data.file.fileId,
              expectedScope: scopeA,
            });
            assert.isTrue(previewAfterExt.ok);
            if (!previewAfterExt.ok || previewAfterExt.data.kind !== "sheets") return;
            assert.strictEqual(previewAfterExt.data.workbook.sheets[0]!.cells.A1?.value, 100);
            assert.strictEqual(previewAfterExt.data.workbook.sheets[0]!.cells.B1?.value, 200);

            const csvAfterExt = yield* studio.exportDocument({
              fileId: created.data.file.fileId,
              format: "csv",
              expectedScope: scopeA,
            });
            assert.isTrue(csvAfterExt.ok);
            if (!csvAfterExt.ok) return;
            assert.isTrue(csvAfterExt.data.contentUtf8?.startsWith("100,200,2,#REF!"));
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }).pipe(Effect.provide(harness.layer));
      }),
    { timeout: 25_000 },
  );
});
