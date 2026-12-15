/**
 * Pure, dependency-free OOXML `.xlsx` and `.pptx` ZIP fixture builders shared
 * by Node parser tests (`StudioOfficeParsers.test.ts`) and jsdom UI tests
 * (`StudioOfficeViewersUi.test.tsx`).
 */

export interface TestZipFile {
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

export const buildTestZip = (files: ReadonlyArray<TestZipFile>): Uint8Array => {
  const encoder = new TextEncoder();
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const raw = typeof file.content === "string" ? encoder.encode(file.content) : file.content;
    const useDeflate = file.compressedPayload !== undefined;
    const payload = file.compressedPayload ?? raw;
    const method = useDeflate ? 8 : 0;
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

  const totalLen = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
};

// Minimal valid 1x1 PNG raster image.
const tinyPng = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

export const makeSampleXlsx = (compress?: (raw: Uint8Array) => Uint8Array): Uint8Array => {
  const enc = new TextEncoder();
  const entry = (name: string, text: string): TestZipFile => {
    const raw = enc.encode(text);
    return {
      name,
      content: raw,
      ...(compress !== undefined ? { compressedPayload: compress(raw) } : {}),
    };
  };
  return buildTestZip([
    entry(
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>
            <sheet name="Revenue" sheetId="1" r:id="rId1"/>
            <sheet name="Assumptions" sheetId="2" r:id="rId2"/>
          </sheets>
        </workbook>`,
    ),
    entry(
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
        </Relationships>`,
    ),
    entry(
      "xl/sharedStrings.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <si><t>Quarter</t></si>
          <si><t>Amount</t></si>
          <si><t>Growth</t></si>
          <si><t>Close Date</t></si>
          <si><t>Q1</t></si>
          <si><t>Q2</t></si>
          <si><t>Total</t></si>
        </sst>`,
    ),
    entry(
      "xl/styles.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <numFmts count="1">
            <numFmt numFmtId="164" formatCode="$#,##0.00"/>
          </numFmts>
          <cellXfs count="4">
            <xf numFmtId="0"/>
            <xf numFmtId="164"/>
            <xf numFmtId="10"/>
            <xf numFmtId="14"/>
          </cellXfs>
        </styleSheet>`,
    ),
    entry(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetViews>
            <sheetView tabSelected="1" workbookViewId="0">
              <pane xSplit="1" ySplit="1" state="frozen"/>
            </sheetView>
          </sheetViews>
          <cols>
            <col min="1" max="1" width="18"/>
            <col min="2" max="4" width="16"/>
          </cols>
          <sheetData>
            <row r="1">
              <c r="A1" t="s"><v>0</v></c>
              <c r="B1" t="s"><v>1</v></c>
              <c r="C1" t="s"><v>2</v></c>
              <c r="D1" t="s"><v>3</v></c>
            </row>
            <row r="2">
              <c r="A2" t="s"><v>4</v></c>
              <c r="B2" s="1"><v>1250.5</v></c>
              <c r="C2" s="2"><v>0.125</v></c>
              <c r="D2" s="3"><v>46096</v></c>
            </row>
            <row r="3">
              <c r="A3" t="s"><v>5</v></c>
              <c r="B3" s="1"><v>2500</v></c>
              <c r="C3" s="2"><v>0.25</v></c>
            </row>
            <row r="4">
              <c r="A4" t="s"><v>6</v></c>
              <c r="B4" s="1"><f>SUM(B2:B3)</f><v>3750.5</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    ),
    entry(
      "xl/worksheets/sheet2.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="inlineStr"><is><t>Active</t></is></c>
              <c r="B1" t="b"><v>1</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    ),
  ]);
};

export const makeSamplePptx = (compress?: (raw: Uint8Array) => Uint8Array): Uint8Array => {
  const enc = new TextEncoder();
  const entry = (name: string, text: string): TestZipFile => {
    const raw = enc.encode(text);
    return {
      name,
      content: raw,
      ...(compress !== undefined ? { compressedPayload: compress(raw) } : {}),
    };
  };
  return buildTestZip([
    entry(
      "ppt/presentation.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                        xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <p:sldIdLst>
            <p:sldId id="256" r:id="rId1"/>
            <p:sldId id="257" r:id="rId2"/>
          </p:sldIdLst>
          <p:sldSz cx="12192000" cy="6858000"/>
        </p:presentation>`,
    ),
    entry(
      "ppt/_rels/presentation.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
          <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
        </Relationships>`,
    ),
    entry(
      "ppt/slides/slide1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                <p:spPr><a:xfrm><a:off x="609600" y="685800"/><a:ext cx="10972800" cy="1000000"/></a:xfrm></p:spPr>
                <p:txBody><a:p><a:r><a:rPr b="1"/><a:t>Q4 Revenue Review</a:t></a:r></a:p></p:txBody>
              </p:sp>
              <p:sp>
                <p:nvSpPr><p:nvPr/></p:nvSpPr>
                <p:spPr><a:xfrm><a:off x="609600" y="2000000"/><a:ext cx="10972800" cy="3000000"/></a:xfrm></p:spPr>
                <p:txBody>
                  <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t>ARR grew 38% YoY</a:t></a:r></a:p>
                  <a:p><a:pPr lvl="1"/><a:r><a:t>Net retention at 124%</a:t></a:r></a:p>
                </p:txBody>
              </p:sp>
            </p:spTree>
          </p:cSld>
        </p:sld>`,
    ),
    entry(
      "ppt/slides/_rels/slide1.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
        </Relationships>`,
    ),
    entry(
      "ppt/notesSlides/notesSlide1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
                <p:txBody><a:p><a:r><a:t>Emphasize enterprise momentum.</a:t></a:r></a:p></p:txBody>
              </p:sp>
            </p:spTree>
          </p:cSld>
        </p:notes>`,
    ),
    entry(
      "ppt/slides/slide2.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
               xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <p:cSld>
            <p:spTree>
              <p:graphicFrame>
                <a:xfrm><a:off x="609600" y="685800"/><a:ext cx="6000000" cy="2400000"/></a:xfrm>
                <a:graphic><a:graphicData><a:tbl>
                  <a:tr>
                    <a:tc><a:txBody><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc>
                    <a:tc><a:txBody><a:p><a:r><a:t>Revenue</a:t></a:r></a:p></a:txBody></a:tc>
                  </a:tr>
                  <a:tr>
                    <a:tc><a:txBody><a:p><a:r><a:t>NA</a:t></a:r></a:p></a:txBody></a:tc>
                    <a:tc><a:txBody><a:p><a:r><a:t>$2.4M</a:t></a:r></a:p></a:txBody></a:tc>
                  </a:tr>
                </a:tbl></a:graphicData></a:graphic>
              </p:graphicFrame>
              <p:pic>
                <p:nvPicPr><p:cNvPr id="3" name="Chart" descr="Quarterly chart"/></p:nvPicPr>
                <p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill>
                <p:spPr><a:xfrm><a:off x="7000000" y="685800"/><a:ext cx="4000000" cy="2400000"/></a:xfrm></p:spPr>
              </p:pic>
              <p:pic>
                <p:nvPicPr><p:cNvPr id="4" name="MaliciousSvg" descr="SVG attack"/></p:nvPicPr>
                <p:blipFill><a:blip r:embed="rIdSvgAttack"/></p:blipFill>
                <p:spPr><a:xfrm><a:off x="1000000" y="4000000"/><a:ext cx="2000000" cy="1000000"/></a:xfrm></p:spPr>
              </p:pic>
            </p:spTree>
          </p:cSld>
        </p:sld>`,
    ),
    entry(
      "ppt/slides/_rels/slide2.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/>
          <Relationship Id="rIdSvgAttack" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/evil.svg"/>
        </Relationships>`,
    ),
    { name: "ppt/media/chart.png", content: tinyPng },
    {
      name: "ppt/media/evil.svg",
      content: `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
    },
  ]);
};
