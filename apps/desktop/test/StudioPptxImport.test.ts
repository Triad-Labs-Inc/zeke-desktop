import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { OfficeParseError, openSafeZip } from "../src/office/ooxmlZip.ts";
import { parsePptxDeck } from "../src/office/parsePptx.ts";
import { parseSafeXml } from "../src/office/safeXml.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

interface TestZipFile {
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

const buildTestZip = (files: ReadonlyArray<TestZipFile>): Uint8Array => {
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

  const out = new Uint8Array(offset + centralSize + eocd.byteLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
};

const tinyPng = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

const compressDeflate = (raw: Uint8Array): Uint8Array => new Uint8Array(deflateRawSync(raw));

const makeImportedPptxWithUnsupportedElements = (): Uint8Array => {
  const enc = new TextEncoder();
  const entry = (name: string, content: string | Uint8Array): TestZipFile => {
    const raw = typeof content === "string" ? enc.encode(content) : content;
    return { name, content: raw, compressedPayload: compressDeflate(raw) };
  };
  return buildTestZip([
    entry(
      "ppt/presentation.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldSz cx="12192000" cy="6858000"/>
        <p:sldIdLst>
          <p:sldId id="256" r:id="rId1"/>
          <p:sldId id="257" r:id="rId2"/>
        </p:sldIdLst>
      </p:presentation>`,
    ),
    entry(
      "ppt/_rels/presentation.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships>
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
      </Relationships>`,
    ),
    entry(
      "ppt/slides/slide1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"
             xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"
             xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <p:cSld>
          <p:spTree>
            <p:sp>
              <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
              <p:txBody><a:p><a:r><a:t>Imported Customer Deck</a:t></a:r></a:p></p:txBody>
            </p:sp>
            <p:pic>
              <p:nvPicPr><p:cNvPr id="2" name="Logo" descr="Raster logo"/><p:nvPr/></p:nvPicPr>
              <p:blipFill><a:blip r:embed="rIdPng"/></p:blipFill>
            </p:pic>
            <p:pic>
              <p:nvPicPr><p:cNvPr id="3" name="Vector" descr="Unsafe SVG"/><p:nvPr/></p:nvPicPr>
              <p:blipFill><a:blip r:embed="rIdSvg"/></p:blipFill>
            </p:pic>
            <p:graphicFrame>
              <a:graphic>
                <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
                  <c:chart r:id="rIdChart"/>
                </a:graphicData>
              </a:graphic>
            </p:graphicFrame>
            <p:graphicFrame>
              <a:graphic>
                <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">
                  <dgm:relIds r:dm="rIdDgm"/>
                </a:graphicData>
              </a:graphic>
            </p:graphicFrame>
          </p:spTree>
        </p:cSld>
      </p:sld>`,
    ),
    entry(
      "ppt/slides/_rels/slide1.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships>
        <Relationship Id="rIdPng" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
        <Relationship Id="rIdSvg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/icon.svg"/>
        <Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>
        <Relationship Id="rIdDgm" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>
        <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
      </Relationships>`,
    ),
    entry(
      "ppt/slides/slide2.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <p:cSld>
          <p:spTree>
            <p:sp>
              <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
              <p:txBody><a:p><a:r><a:t>Embedded Media &amp; OLE</a:t></a:r></a:p></p:txBody>
            </p:sp>
            <mc:AlternateContent>
              <mc:Choice Requires="v">
                <p:graphicFrame>
                  <a:graphic>
                    <a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">
                      <p:oleObj spid="_x0000_s1026" name="Worksheet" r:id="rIdOle"/>
                    </a:graphicData>
                  </a:graphic>
                </p:graphicFrame>
              </mc:Choice>
            </mc:AlternateContent>
            <p:pic>
              <p:nvPicPr>
                <p:cNvPr id="5" name="Demo video"/>
                <p:nvPr><a:videoFile r:link="rIdVideo"/></p:nvPr>
              </p:nvPicPr>
              <p:blipFill><a:blip r:embed="rIdPng"/></p:blipFill>
            </p:pic>
          </p:spTree>
        </p:cSld>
      </p:sld>`,
    ),
    entry(
      "ppt/slides/_rels/slide2.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships>
        <Relationship Id="rIdPng" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
        <Relationship Id="rIdOle" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/oleObject1.bin"/>
        <Relationship Id="rIdVideo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/demo.mp4"/>
      </Relationships>`,
    ),
    entry(
      "ppt/notesSlides/notesSlide1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:txBody><a:p><a:r><a:t>Original slide 1 speaker note.</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld>
      </p:notes>`,
    ),
    entry("ppt/media/logo.png", tinyPng),
    entry(
      "ppt/media/icon.svg",
      "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
    ),
  ]);
};

describe("Imported .pptx Preservation, Fidelity Warnings & OOXML Hardening (#387)", () => {
  it.effect(
    "preserves imported .pptx original bytes verbatim in imports/ and library/ and serves inline preview bytes safely",
    () =>
      Effect.gen(function* () {
        const externalDir = makeTempDir("zeke-pptx-import-");
        const sourceBytes = makeImportedPptxWithUnsupportedElements();
        const sourceSha = createHash("sha256").update(sourceBytes).digest("hex");
        const pptxPath = path.join(externalDir, "customer-deck.pptx");
        writeFileSync(pptxPath, sourceBytes);

        const harness = makeStudioHarness();

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;

          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [pptxPath],
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const fileId = imported.data[0]!.fileId!;

          // Verify library metadata and preserved original bytes on disk.
          const filesRes = yield* studio.listLibraryFiles({ expectedScope: scopeA });
          assert.isTrue(filesRes.ok);
          if (!filesRes.ok) return;
          const record = filesRes.data.find((f) => f.fileId === fileId);
          assert.isDefined(record);
          assert.isNotNull(record.originalPath);

          const scopeDir = dirs.scopeDir(scopeA);
          const originalDiskBytes = readFileSync(
            path.join(scopeDir, ...record.originalPath.split("/")),
          );
          const currentDiskBytes = readFileSync(
            path.join(scopeDir, ...record.storagePath.split("/")),
          );
          assert.strictEqual(
            createHash("sha256").update(originalDiskBytes).digest("hex"),
            sourceSha,
          );
          assert.strictEqual(
            createHash("sha256").update(currentDiskBytes).digest("hex"),
            sourceSha,
          );

          // Inline preview returns exact original bytes without modifying the file.
          const preview = yield* studio.readLibraryFilePreview({
            fileId,
            expectedScope: scopeA,
          });
          assert.isTrue(preview.ok);
          if (!preview.ok || preview.data.kind === "slides") return;
          assert.strictEqual(
            preview.data.mimeType,
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          );
          assert.strictEqual(
            createHash("sha256").update(preview.data.bytes).digest("hex"),
            sourceSha,
          );

          // Parse returned preview bytes and verify fidelity warnings for every unsupported element!
          const parsed = yield* Effect.promise(() => parsePptxDeck(preview.data.bytes));
          assert.strictEqual(parsed.slides.length, 2);
          assert.strictEqual(parsed.slides[0]!.title, "Imported Customer Deck");
          assert.strictEqual(parsed.slides[0]!.notes, "Original slide 1 speaker note.");
          // Raster PNG rendered; SVG skipped.
          assert.strictEqual(
            parsed.slides[0]!.elements.filter((el) => el.kind === "image").length,
            1,
          );

          const warningKinds = parsed.warnings.map((w) => w.kind);
          assert.include(warningKinds, "chart");
          assert.include(warningKinds, "smartart");
          assert.include(warningKinds, "ole");
          assert.include(warningKinds, "media");
          assert.include(warningKinds, "unsupported_image");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("rejects XXE/DOCTYPE XML, path traversal, zip bombs, and enforces truncation limits", async () => {
    // 1. XXE / DOCTYPE rejected immediately.
    let xxeErr: unknown;
    try {
      parseSafeXml(
        `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><a/>`,
      );
    } catch (e) {
      xxeErr = e;
    }
    assert.instanceOf(xxeErr, OfficeParseError);
    assert.strictEqual(xxeErr.code, "xxe_rejected");

    // 2. Path traversal entry rejected.
    const traversalZip = buildTestZip([{ name: "../escape.xml", content: "<a/>" }]);
    let traversalErr: unknown;
    try {
      openSafeZip(traversalZip);
    } catch (e) {
      traversalErr = e;
    }
    assert.instanceOf(traversalErr, OfficeParseError);
    assert.strictEqual(traversalErr.code, "malformed_zip");

    // 3. Zip bomb with forged header aborted by streaming decompression cap.
    const bombPng = new Uint8Array(64 * 1024);
    bombPng.set(tinyPng.subarray(0, 8), 0);
    const bombPptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0"?>
          <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
          </p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0"?>
          <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <p:cSld><p:spTree>
              <p:sp><p:txBody><a:p><a:r><a:t>Safe Title</a:t></a:r></a:p></p:txBody></p:sp>
              <p:pic><p:nvPicPr><p:cNvPr id="1" name="bomb"/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdBomb"/></p:blipFill></p:pic>
            </p:spTree></p:cSld>
          </p:sld>`,
      },
      {
        name: "ppt/slides/_rels/slide1.xml.rels",
        content: `<?xml version="1.0"?><Relationships><Relationship Id="rIdBomb" Target="../media/bomb.png"/></Relationships>`,
      },
      {
        name: "ppt/media/bomb.png",
        content: bombPng,
        compressedPayload: compressDeflate(bombPng),
        forgeUncompressedSize: 64,
      },
    ]);

    const deck = await parsePptxDeck(bombPptx, {
      zipLimits: {
        maxArchiveBytes: 1024 * 1024,
        maxEntryCount: 64,
        maxEntryUncompressedBytes: 16 * 1024,
        maxTotalUncompressedBytes: 40 * 1024,
      },
    });
    assert.strictEqual(deck.slides.length, 1);
    assert.isTrue(deck.truncated);
    assert.strictEqual(deck.slides[0]!.title, "Safe Title");
    assert.strictEqual(deck.slides[0]!.elements.filter((e) => e.kind === "image").length, 0);

    // 4. Deeply nested groups (> 8) surface group_depth_exceeded warning.
    const nestedOpen = "<p:grpSp>".repeat(10);
    const nestedClose = "</p:grpSp>".repeat(10);
    const nestedPptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>${nestedOpen}<p:sp><p:txBody><a:p><a:r><a:t>Deep</a:t></a:r></a:p></p:txBody></p:sp>${nestedClose}</p:spTree></p:cSld></p:sld>`,
      },
    ]);
    const nestedDeck = await parsePptxDeck(nestedPptx);
    assert.isTrue(nestedDeck.truncated);
    assert.isTrue(nestedDeck.warnings.some((w) => w.kind === "group_depth_exceeded"));

    // 5. Table-only <p:graphicFrame> parses cleanly with ZERO unsupported_graphic warnings.
    const tableOnlyPptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0"?>
          <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <p:cSld><p:spTree>
              <p:graphicFrame>
                <p:nvGraphicFramePr><p:cNvPr id="2" name="Table 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
                <p:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="2000000"/></p:xfrm>
                <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
                  <a:tbl><a:tr h="370840"><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl>
                </a:graphicData></a:graphic>
              </p:graphicFrame>
            </p:spTree></p:cSld>
          </p:sld>`,
      },
    ]);
    const tableOnlyDeck = await parsePptxDeck(tableOnlyPptx);
    assert.strictEqual(tableOnlyDeck.warnings.length, 0);
    assert.strictEqual(
      tableOnlyDeck.slides[0]!.elements.filter((e) => e.kind === "table").length,
      1,
    );

    // 6. Moved & scaled <p:grpSp> carries group off/ext/chOff/chExt into child slide boxes.
    const groupedPptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0"?>
          <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <p:cSld><p:spTree>
              <p:grpSp>
                <p:nvGrpSpPr><p:cNvPr id="10" name="Group 1"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
                <p:grpSpPr>
                  <a:xfrm>
                    <a:off x="3048000" y="1714500"/>
                    <a:ext cx="6096000" cy="3429000"/>
                    <a:chOff x="0" y="0"/>
                    <a:chExt cx="12192000" cy="6858000"/>
                  </a:xfrm>
                </p:grpSpPr>
                <p:sp>
                  <p:nvSpPr><p:cNvPr id="11" name="Grouped Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
                  <p:spPr>
                    <a:xfrm>
                      <a:off x="0" y="0"/>
                      <a:ext cx="6096000" cy="3429000"/>
                    </a:xfrm>
                  </p:spPr>
                  <p:txBody><a:p><a:r><a:t>Inside Group</a:t></a:r></a:p></p:txBody>
                </p:sp>
              </p:grpSp>
            </p:spTree></p:cSld>
          </p:sld>`,
      },
    ]);
    const groupedDeck = await parsePptxDeck(groupedPptx);
    const groupedText = groupedDeck.slides[0]!.elements[0]!;
    assert.strictEqual(groupedText.kind, "text");
    assert.deepStrictEqual(groupedText.box, { xPct: 25, yPct: 25, wPct: 25, hPct: 25 });
  });
});
