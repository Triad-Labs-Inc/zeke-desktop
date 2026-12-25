import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, deflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * Minimal, deterministic OOXML `.pptx` post-processor for slide XML that
 * PptxGenJS 4.0.1 gets wrong:
 * - it omits ECMA-376 `<p:graphicFrame><p:xfrm rot="...">` rotation on tables
 *   and charts;
 * - it writes an `<a:pPr>` before every run, so a paragraph with several runs
 *   has several, where the schema allows one and only as the first child;
 * - it cannot round a picture's corners or give it a border.
 *
 * Unmodified archive entries (media, charts, styles, relationships) copy their
 * original compressed bytes verbatim without re-compression.
 */

const eocdSignature = 0x06054b50;
const centralDirSignature = 0x02014b50;
const localHeaderSignature = 0x04034b50;
const maxEocdCommentBytes = 65_535;
const fullCircleRotUnits = 360 * 60_000;

interface ParsedZipEntry {
  readonly nameBytes: Uint8Array;
  readonly name: string;
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly flags: number;
  readonly method: number;
  readonly modTime: number;
  readonly modDate: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly extraBytes: Uint8Array;
  readonly commentBytes: Uint8Array;
  readonly intAttr: number;
  readonly extAttr: number;
  readonly compressedData: Uint8Array;
}

const findEocdOffset = (view: DataView, byteLength: number): number => {
  if (byteLength < 22) {
    throw new Error("Invalid PPTX ZIP archive.");
  }
  const minOffset = Math.max(0, byteLength - 22 - maxEocdCommentBytes);
  for (let offset = byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === eocdSignature) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === byteLength) {
        return offset;
      }
    }
  }
  throw new Error("PPTX ZIP end-of-central-directory record not found.");
};

const readZipEntries = (bytes: Uint8Array): Array<ParsedZipEntry> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(view, bytes.byteLength);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (
    diskNumber !== 0 ||
    cdDisk !== 0 ||
    diskEntries !== entryCount ||
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("Unsupported multi-disk or ZIP64 PPTX archive.");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("PPTX ZIP central directory exceeds archive bounds.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries: Array<ParsedZipEntry> = [];
  let cursor = cdOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || view.getUint32(cursor, true) !== centralDirSignature) {
      throw new Error("Corrupt PPTX ZIP central directory header.");
    }
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const versionNeeded = view.getUint16(cursor + 6, true);
    const flags = view.getUint16(cursor + 8, true);
    if ((flags & 0x0001) !== 0) {
      throw new Error("Encrypted PPTX ZIP entries are not supported.");
    }
    const method = view.getUint16(cursor + 10, true);
    const modTime = view.getUint16(cursor + 12, true);
    const modDate = view.getUint16(cursor + 14, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const intAttr = view.getUint16(cursor + 36, true);
    const extAttr = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLen;
    const commentStart = extraStart + extraLen;
    const nextCursor = commentStart + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new Error("PPTX ZIP central directory entry exceeds bounds.");
    }

    const nameBytes = bytes.subarray(nameStart, extraStart);
    const extraBytes = bytes.subarray(extraStart, commentStart);
    const commentBytes = bytes.subarray(commentStart, nextCursor);
    const name = decoder.decode(nameBytes);

    if (
      localHeaderOffset + 30 > cdOffset ||
      view.getUint32(localHeaderOffset, true) !== localHeaderSignature
    ) {
      throw new Error("Corrupt PPTX ZIP local file header.");
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error("PPTX ZIP entry payload exceeds archive bounds.");
    }

    entries.push({
      nameBytes,
      name,
      versionMadeBy,
      versionNeeded,
      // Clear bit 3 (data descriptor) since we always emit exact CRC + sizes in the local header.
      flags: flags & ~0x0008,
      method,
      modTime,
      modDate,
      crc,
      compressedSize,
      uncompressedSize,
      extraBytes,
      commentBytes,
      intAttr,
      extAttr,
      compressedData: bytes.subarray(dataStart, dataEnd),
    });

    cursor = nextCursor;
  }

  return entries;
};

const deflateRawAsync = promisify(deflateRaw);

/** Pictures are compressed already: doing it again takes long and saves nothing. */
const isCompressedAlready = (name: string) => /\.(?:png|jpe?g|gif|webp)$/i.test(name);

/**
 * An archive of `files` by their paths, in order; the first is what a reader
 * sees first. Text is compressed off this thread, and between files others
 * get their turn.
 */
export const zipOf = async (
  files: ReadonlyArray<readonly [name: string, bytes: Uint8Array]>,
): Promise<Uint8Array> => {
  const entries: Array<ParsedZipEntry> = [];
  for (const [name, bytes] of files) {
    const isStored = isCompressedAlready(name);
    const compressedData = isStored ? bytes : await deflateRawAsync(bytes);
    if (isStored) await setImmediate();
    entries.push({
      nameBytes: new TextEncoder().encode(name),
      name,
      versionMadeBy: 20,
      versionNeeded: 20,
      flags: 0,
      method: isStored ? 0 : 8,
      modTime: 0,
      // 1 January 1980, the earliest there is: the file says nothing of when it was made.
      modDate: 0x21,
      crc: crc32(bytes),
      compressedSize: compressedData.byteLength,
      uncompressedSize: bytes.byteLength,
      extraBytes: new Uint8Array(0),
      commentBytes: new Uint8Array(0),
      intAttr: 0,
      extAttr: 0,
      compressedData,
    });
  }
  return writeZipEntries(entries);
};

const writeZipEntries = (entries: ReadonlyArray<ParsedZipEntry>): Uint8Array => {
  let localTotal = 0;
  let cdTotal = 0;
  for (const entry of entries) {
    localTotal += 30 + entry.nameBytes.byteLength + entry.compressedData.byteLength;
    cdTotal +=
      46 + entry.nameBytes.byteLength + entry.extraBytes.byteLength + entry.commentBytes.byteLength;
  }

  const totalBytes = localTotal + cdTotal + 22;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const localOffsets: Array<number> = [];
  let offset = 0;

  for (const entry of entries) {
    localOffsets.push(offset);
    view.setUint32(offset, localHeaderSignature, true);
    view.setUint16(offset + 4, entry.versionNeeded, true);
    view.setUint16(offset + 6, entry.flags, true);
    view.setUint16(offset + 8, entry.method, true);
    view.setUint16(offset + 10, entry.modTime, true);
    view.setUint16(offset + 12, entry.modDate, true);
    view.setUint32(offset + 14, entry.crc, true);
    view.setUint32(offset + 18, entry.compressedSize, true);
    view.setUint32(offset + 22, entry.uncompressedSize, true);
    view.setUint16(offset + 26, entry.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;

    out.set(entry.nameBytes, offset);
    offset += entry.nameBytes.byteLength;
    out.set(entry.compressedData, offset);
    offset += entry.compressedData.byteLength;
  }

  const cdStart = offset;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    view.setUint32(offset, centralDirSignature, true);
    view.setUint16(offset + 4, entry.versionMadeBy, true);
    view.setUint16(offset + 6, entry.versionNeeded, true);
    view.setUint16(offset + 8, entry.flags, true);
    view.setUint16(offset + 10, entry.method, true);
    view.setUint16(offset + 12, entry.modTime, true);
    view.setUint16(offset + 14, entry.modDate, true);
    view.setUint32(offset + 16, entry.crc, true);
    view.setUint32(offset + 20, entry.compressedSize, true);
    view.setUint32(offset + 24, entry.uncompressedSize, true);
    view.setUint16(offset + 28, entry.nameBytes.byteLength, true);
    view.setUint16(offset + 30, entry.extraBytes.byteLength, true);
    view.setUint16(offset + 32, entry.commentBytes.byteLength, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, entry.intAttr, true);
    view.setUint32(offset + 38, entry.extAttr, true);
    view.setUint32(offset + 42, localOffsets[i]!, true);
    offset += 46;

    out.set(entry.nameBytes, offset);
    offset += entry.nameBytes.byteLength;
    out.set(entry.extraBytes, offset);
    offset += entry.extraBytes.byteLength;
    out.set(entry.commentBytes, offset);
    offset += entry.commentBytes.byteLength;
  }

  view.setUint32(offset, eocdSignature, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, entries.length, true);
  view.setUint16(offset + 10, entries.length, true);
  view.setUint32(offset + 12, cdTotal, true);
  view.setUint32(offset + 16, cdStart, true);
  view.setUint16(offset + 20, 0, true);

  return out;
};

/**
 * Injects `rot="<60000ths>"` onto `<p:xfrm>` inside `<p:graphicFrame>` elements
 * whose `<p:cNvPr name="...">` matches an entry in `rotationsByName`.
 */
export const injectGraphicFrameRotationsXml = (
  slideXml: string,
  rotationsByName: ReadonlyMap<string, number>,
): string => {
  if (rotationsByName.size === 0) {
    return slideXml;
  }
  const openToken = "<p:graphicFrame";
  const closeToken = "</p:graphicFrame>";
  let out = "";
  let cursor = 0;

  while (cursor < slideXml.length) {
    const start = slideXml.indexOf(openToken, cursor);
    if (start < 0) {
      out += slideXml.slice(cursor);
      break;
    }
    const afterTag = slideXml[start + openToken.length];
    if (
      afterTag !== ">" &&
      afterTag !== " " &&
      afterTag !== "\t" &&
      afterTag !== "\n" &&
      afterTag !== "\r"
    ) {
      out += slideXml.slice(cursor, start + openToken.length);
      cursor = start + openToken.length;
      continue;
    }
    const closeIdx = slideXml.indexOf(closeToken, start + openToken.length);
    if (closeIdx < 0) {
      out += slideXml.slice(cursor);
      break;
    }
    const end = closeIdx + closeToken.length;
    out += slideXml.slice(cursor, start);

    const frameXml = slideXml.slice(start, end);
    const graphicMatch = /<a:graphic(?:\s|>)/.exec(frameXml);
    const graphicIdx = graphicMatch !== null ? graphicMatch.index : -1;
    const searchSlice = graphicIdx >= 0 ? frameXml.slice(0, graphicIdx) : frameXml;
    const tailSlice = graphicIdx >= 0 ? frameXml.slice(graphicIdx) : "";
    const nameMatch = /<p:cNvPr\b[^>]*\bname="([^"]+)"/.exec(searchSlice);
    const rotUnits = nameMatch !== null ? rotationsByName.get(nameMatch[1]!) : undefined;
    if (
      rotUnits !== undefined &&
      Number.isSafeInteger(rotUnits) &&
      rotUnits > 0 &&
      rotUnits < fullCircleRotUnits
    ) {
      const patchedHead = searchSlice.replace(
        /<p:xfrm(\s[^>]*)?(\/?)>/,
        (_match, attrs?: string, selfClose?: string) => {
          const cleanAttrs = attrs !== undefined ? attrs.replace(/\s+rot="[^"]*"/g, "") : "";
          return `<p:xfrm rot="${rotUnits}"${cleanAttrs}${selfClose ?? ""}>`;
        },
      );
      out += patchedHead + tailSlice;
    } else {
      out += frameXml;
    }

    cursor = end;
  }

  return out;
};

const paragraphPattern = /<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g;
const paragraphPropertiesPattern = /<a:pPr\b[^>]*\/>|<a:pPr\b[^>]*>[\s\S]*?<\/a:pPr>/g;

/** Keeps each paragraph's first `<a:pPr>` (which PptxGenJS writes first) and drops the rest. */
export const keepFirstParagraphPropertiesXml = (slideXml: string): string =>
  slideXml.replace(paragraphPattern, (paragraphXml) => {
    let seenFirst = false;
    return paragraphXml.replace(paragraphPropertiesPattern, (propertiesXml) => {
      if (seenFirst) {
        return "";
      }
      seenFirst = true;
      return propertiesXml;
    });
  });

/** What a picture needs that PptxGenJS cannot write: rounded corners and a border. */
export interface PptxPictureFrame {
  /** Corner radius as the OOXML `roundRect` adjust value, in (0, 50000]. */
  readonly cornerAdjust?: number;
  readonly border?: {
    /** Six hex digits, no `#`. */
    readonly color: string;
    readonly widthEmu: number;
  };
}

const pictureCloseToken = "</p:pic>";
// PptxGenJS writes `ellipse` for a round picture (`rounding: true`), else `rect`.
const pictureGeometryPattern = /<a:prstGeom prst="(rect|ellipse)">\s*<a:avLst\/>\s*<\/a:prstGeom>/;

/**
 * Gives each `<p:pic>` named in `framesByName` rounded corners (a `roundRect`
 * geometry in place of `rect`) and a border (an `<a:ln>` after the geometry).
 * A round picture keeps its `ellipse` and takes only the border.
 */
export const framePicturesXml = (
  slideXml: string,
  framesByName: ReadonlyMap<string, PptxPictureFrame>,
): string => {
  if (framesByName.size === 0) {
    return slideXml;
  }
  return slideXml.replace(/<p:pic>[\s\S]*?<\/p:pic>/g, (pictureXml) => {
    const name = /<p:cNvPr\b[^>]*\bname="([^"]+)"/.exec(pictureXml)?.[1];
    const frame = name !== undefined ? framesByName.get(name) : undefined;
    const shape = pictureGeometryPattern.exec(pictureXml)?.[1];
    if (frame === undefined || shape === undefined) {
      return pictureXml;
    }
    const adjust =
      frame.cornerAdjust !== undefined
        ? Math.round(Math.min(50_000, Math.max(0, frame.cornerAdjust)))
        : 0;
    const geometry =
      shape === "ellipse"
        ? `<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>`
        : adjust > 0
          ? `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${adjust}"/></a:avLst></a:prstGeom>`
          : `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`;
    const border =
      frame.border !== undefined && /^[0-9A-F]{6}$/i.test(frame.border.color)
        ? `<a:ln w="${Math.max(0, Math.round(frame.border.widthEmu))}"><a:solidFill><a:srgbClr val="${frame.border.color.toUpperCase()}"/></a:solidFill></a:ln>`
        : "";
    const framed = pictureXml.replace(pictureGeometryPattern, `${geometry}${border}`);
    return framed.endsWith(pictureCloseToken) ? framed : pictureXml;
  });
};

/** What to change on one slide: table and chart rotations, and picture frames, by object name. */
export interface PptxSlidePatches {
  readonly frameRotations: ReadonlyMap<string, number>;
  readonly pictureFrames: ReadonlyMap<string, PptxPictureFrame>;
}

const slideEntryPattern = /^ppt\/slides\/slide\d+\.xml$/;

/**
 * Rewrites every `ppt/slides/slideN.xml` entry of a PptxGenJS `.pptx` archive:
 * keeps one `<a:pPr>` per paragraph, attaches `<p:xfrm rot="...">` to the
 * rotated table and chart frames and frames the pictures named in
 * `patchesBySlidePath`.
 */
export const patchPptxSlides = (
  pptxBytes: Uint8Array,
  patchesBySlidePath: ReadonlyMap<string, PptxSlidePatches>,
): Uint8Array => {
  const entries = readZipEntries(pptxBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let anyChanged = false;

  const updated = entries.map((entry): ParsedZipEntry => {
    if (!slideEntryPattern.test(entry.name)) {
      return entry;
    }
    const rawBytes =
      entry.method === 8
        ? inflateRawSync(entry.compressedData)
        : entry.method === 0
          ? entry.compressedData
          : null;
    if (rawBytes === null) {
      throw new Error(`Unsupported compression method ${entry.method} for ${entry.name}.`);
    }
    const originalXml = decoder.decode(rawBytes);
    const patches = patchesBySlidePath.get(entry.name);
    const withParagraphs = keepFirstParagraphPropertiesXml(originalXml);
    const patchedXml =
      patches === undefined
        ? withParagraphs
        : framePicturesXml(
            injectGraphicFrameRotationsXml(withParagraphs, patches.frameRotations),
            patches.pictureFrames,
          );
    if (patchedXml === originalXml) {
      return entry;
    }
    anyChanged = true;
    const patchedRaw = Buffer.from(patchedXml, "utf8");
    const patchedCompressed = deflateRawSync(patchedRaw);
    return {
      ...entry,
      // PKWARE APPNOTE §4.4.3.2 requires versionNeeded >= 20 (ZIP 2.0) for Deflate (method 8).
      versionNeeded: Math.max(entry.versionNeeded, 20),
      method: 8,
      crc: crc32(patchedRaw) >>> 0,
      compressedSize: patchedCompressed.byteLength,
      uncompressedSize: patchedRaw.byteLength,
      compressedData: new Uint8Array(
        patchedCompressed.buffer,
        patchedCompressed.byteOffset,
        patchedCompressed.byteLength,
      ),
    };
  });

  return anyChanged ? writeZipEntries(updated) : pptxBytes;
};
