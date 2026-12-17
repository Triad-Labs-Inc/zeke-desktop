import { promisify } from "node:util";
import { inflate } from "node:zlib";
import {
  buildPdfFontCMapContext,
  type CMapTable,
  extractEnclosingObjNum,
  findPdfKeyword,
  parseCMapTable,
  pdfMaxTotalCMapEntries,
} from "./studioPdfFonts.ts";

const inflateAsync = promisify(inflate);

/**
 * Pure-TypeScript bounded PDF plain-text extractor for Studio's local FTS5
 * search index. Runs inside Studio's dedicated extraction worker thread with
 * strict stream count, decompression, and linear-time parsing caps — never
 * imports `pdfjs-dist` (which is restricted to `renderer/lib/pdf.ts` and
 * `lib/pdfWorker.ts`).
 */

const pdfMaxStreams = 256;
const pdfMaxStreamUncompressedBytes = 4 * 1024 * 1024;
const pdfMaxTotalUncompressedBytes = 16 * 1024 * 1024;
const pdfMaxOutputChars = 256 * 1024;

const latin1Decoder = new TextDecoder("latin1");

const isPdfNameChar = (ch: string): boolean => {
  if (ch.length === 0) {
    return false;
  }
  const code = ch.charCodeAt(0);
  if (code <= 0x20 || code > 0x7e) {
    return false;
  }
  return (
    ch !== "/" &&
    ch !== "<" &&
    ch !== ">" &&
    ch !== "(" &&
    ch !== ")" &&
    ch !== "[" &&
    ch !== "]" &&
    ch !== "{" &&
    ch !== "}" &&
    ch !== "%"
  );
};

const decodePdfHexToString = (hexRaw: string, cmap: CMapTable | null, maxChars: number): string => {
  if (maxChars <= 0) {
    return "";
  }
  const cleaned = hexRaw.replace(/\s+/g, "").toUpperCase();
  if (cleaned.length === 0) {
    return "";
  }
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;

  // UTF-16BE BOM (`FEFF`)
  if (padded.startsWith("FEFF") && padded.length >= 8) {
    let out = "";
    for (let i = 4; i + 3 < padded.length && out.length < maxChars; i += 4) {
      const code = Number.parseInt(padded.slice(i, i + 4), 16);
      if (!Number.isNaN(code) && code >= 0x20) {
        out += String.fromCharCode(code);
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
        out += " ";
      }
    }
    return out;
  }

  // Try ToUnicode CMap lookup for the active font when available.
  if (cmap !== null && cmap.charMap.size > 0) {
    let out = "";
    let i = 0;
    let matchedAny = false;
    while (i < padded.length && out.length < maxChars) {
      let matched = false;
      for (const hexLen of cmap.codeLengths) {
        if (i + hexLen <= padded.length) {
          const key = padded.slice(i, i + hexLen);
          const mapped = cmap.charMap.get(key);
          if (mapped !== undefined) {
            out += mapped.slice(0, maxChars - out.length);
            i += hexLen;
            matched = true;
            matchedAny = true;
            break;
          }
        }
      }
      if (!matched) {
        const byte = Number.parseInt(padded.slice(i, i + 2), 16);
        if (!Number.isNaN(byte) && byte >= 0x20 && byte <= 0x7e) {
          out += String.fromCharCode(byte);
        }
        i += 2;
      }
    }
    if (matchedAny) {
      return out;
    }
  }

  // Fallback: single-byte Latin-1 printable characters.
  let out = "";
  for (let i = 0; i + 1 < padded.length && out.length < maxChars; i += 2) {
    const byte = Number.parseInt(padded.slice(i, i + 2), 16);
    if (!Number.isNaN(byte)) {
      if (byte >= 0x20 && byte <= 0xff) {
        out += String.fromCharCode(byte);
      } else if (byte === 0x09 || byte === 0x0a || byte === 0x0d) {
        out += " ";
      }
    }
  }
  return out;
};

const bytesToUpperHex = (bytes: ReadonlyArray<number>): string => {
  let hex = "";
  for (const byte of bytes) {
    hex += (byte & 0xff).toString(16).toUpperCase().padStart(2, "0");
  }
  return hex;
};

const decodePdfLiteralString = (
  input: string,
  startParen: number,
  cmap: CMapTable | null,
  maxChars: number,
): { text: string; end: number } => {
  const maxBytes = Math.max(0, maxChars * 4);
  const rawBytes: Array<number> = [];
  let depth = 1;
  let i = startParen + 1;
  const len = input.length;

  const pushByte = (code: number) => {
    if (rawBytes.length < maxBytes) {
      rawBytes.push(code & 0xff);
    }
  };

  while (i < len && depth > 0) {
    const ch = input.charAt(i);
    if (ch === "\\") {
      i += 1;
      if (i >= len) {
        break;
      }
      const esc = input.charAt(i);
      if (esc === "n") {
        pushByte(0x0a);
        i += 1;
      } else if (esc === "r") {
        pushByte(0x0d);
        i += 1;
      } else if (esc === "t") {
        pushByte(0x09);
        i += 1;
      } else if (esc === "b") {
        pushByte(0x08);
        i += 1;
      } else if (esc === "f") {
        pushByte(0x0c);
        i += 1;
      } else if (esc === "(" || esc === ")" || esc === "\\") {
        pushByte(esc.charCodeAt(0));
        i += 1;
      } else if (esc === "\r") {
        i += input.charAt(i + 1) === "\n" ? 2 : 1;
      } else if (esc === "\n") {
        i += 1;
      } else if (esc >= "0" && esc <= "7") {
        let oct = esc;
        const c1 = input.charAt(i + 1);
        if (c1 >= "0" && c1 <= "7") {
          oct += c1;
          const c2 = input.charAt(i + 2);
          if (c2 >= "0" && c2 <= "7") {
            oct += c2;
          }
        }
        pushByte(Number.parseInt(oct, 8) & 0xff);
        i += oct.length;
      } else {
        pushByte(esc.charCodeAt(0));
        i += 1;
      }
      continue;
    }

    if (ch === "(") {
      depth += 1;
      pushByte(0x28);
    } else if (ch === ")") {
      depth -= 1;
      if (depth > 0) {
        pushByte(0x29);
      }
    } else {
      pushByte(ch.charCodeAt(0));
    }
    i += 1;
  }

  if (rawBytes.length === 0 || maxChars <= 0) {
    return { text: "", end: i };
  }

  if (
    (cmap !== null && cmap.charMap.size > 0) ||
    (rawBytes.length >= 4 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff)
  ) {
    return {
      text: decodePdfHexToString(bytesToUpperHex(rawBytes), cmap, maxChars),
      end: i,
    };
  }

  let out = "";
  for (const code of rawBytes) {
    if (out.length >= maxChars) {
      break;
    }
    if (code >= 0x20) {
      out += String.fromCharCode(code);
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    }
  }
  return { text: out, end: i };
};

const tryReadTfFontName = (
  block: string,
  slashPos: number,
): { readonly fontName: string; readonly end: number } | null => {
  const len = block.length;
  let pos = slashPos + 1;
  while (pos < len && pos < slashPos + 65 && isPdfNameChar(block.charAt(pos))) {
    pos += 1;
  }
  const fontName = block.slice(slashPos + 1, pos);
  if (fontName.length === 0) {
    return null;
  }
  // Look ahead up to 40 chars for `<whitespace><fontSize><whitespace>Tf`.
  const peek = block.slice(pos, Math.min(len, pos + 40));
  const tfMatch = /^\s+[+-]?(?:\d+\.?\d*|\.\d+)\s+Tf(?![A-Za-z0-9_])/.exec(peek);
  if (tfMatch === null) {
    return null;
  }
  return { fontName, end: pos + tfMatch[0].length };
};

const extractTextFromContentStream = (
  content: string,
  streamFonts: ReadonlyMap<string, CMapTable | null>,
  fallbackSingleCMap: CMapTable | null,
  chunks: Array<string>,
  budget: { remaining: number },
) => {
  if (budget.remaining <= 0) {
    return;
  }

  let activeFont: string | null = null;
  const resolveActiveCMap = (): CMapTable | null => {
    if (activeFont !== null && streamFonts.has(activeFont)) {
      return streamFonts.get(activeFont) ?? null;
    }
    return fallbackSingleCMap;
  };

  let cursor = 0;
  while (cursor < content.length && budget.remaining > 0) {
    const btPos = findPdfKeyword(content, "BT", cursor);
    if (btPos < 0) {
      break;
    }
    const bodyStart = btPos + 2;
    const etPos = findPdfKeyword(content, "ET", bodyStart);
    if (etPos < 0) {
      break;
    }
    cursor = etPos + 2;

    const block = content.slice(bodyStart, etPos);
    const blockParts: Array<string> = [];
    let blockChars = 0;
    let i = 0;
    const len = block.length;
    let noMoreCloseAngle = false;

    const appendBlockPart = (part: string) => {
      if (part.length === 0 || blockChars >= budget.remaining) {
        return;
      }
      const allowed = budget.remaining - blockChars;
      const piece = part.length > allowed ? part.slice(0, allowed) : part;
      blockParts.push(piece);
      blockChars += piece.length + 1;
    };

    while (i < len && blockChars < budget.remaining) {
      const ch = block.charAt(i);
      if (ch === "/") {
        const tf = tryReadTfFontName(block, i);
        if (tf !== null) {
          activeFont = tf.fontName;
          i = tf.end;
          continue;
        }
      }
      if (ch === "(") {
        const decoded = decodePdfLiteralString(
          block,
          i,
          resolveActiveCMap(),
          budget.remaining - blockChars,
        );
        i = decoded.end;
        const tail = block.slice(i, i + 8).trimStart();
        if (tail.startsWith("Tj") || tail.startsWith("'") || tail.startsWith('"')) {
          appendBlockPart(decoded.text);
        }
        continue;
      }
      if (ch === "<" && block.charAt(i + 1) !== "<") {
        if (!noMoreCloseAngle) {
          const close = block.indexOf(">", i + 1);
          if (close < 0) {
            noMoreCloseAngle = true;
          } else {
            const hex = block.slice(i + 1, close);
            i = close + 1;
            const tail = block.slice(i, i + 8).trimStart();
            if (tail.startsWith("Tj") || tail.startsWith("'") || tail.startsWith('"')) {
              appendBlockPart(
                decodePdfHexToString(hex, resolveActiveCMap(), budget.remaining - blockChars),
              );
            }
            continue;
          }
        }
      }
      if (ch === "[") {
        // Parse TJ array `[ (Hel) -10 (lo) <0020> ] TJ` in a single linear pass.
        let j = i + 1;
        const arrayParts: Array<string> = [];
        let arrayChars = 0;
        const arrayCap = budget.remaining - blockChars;
        const cmap = resolveActiveCMap();
        while (j < len && block.charAt(j) !== "]") {
          const itemCh = block.charAt(j);
          if (itemCh === "(") {
            const decoded = decodePdfLiteralString(
              block,
              j,
              cmap,
              Math.max(0, arrayCap - arrayChars),
            );
            if (decoded.text.length > 0 && arrayChars < arrayCap) {
              arrayParts.push(decoded.text);
              arrayChars += decoded.text.length;
            }
            j = decoded.end;
          } else if (itemCh === "<" && block.charAt(j + 1) !== "<") {
            if (noMoreCloseAngle) {
              j += 1;
            } else {
              const close = block.indexOf(">", j + 1);
              if (close < 0) {
                noMoreCloseAngle = true;
                j += 1;
              } else {
                if (arrayChars < arrayCap) {
                  const decoded = decodePdfHexToString(
                    block.slice(j + 1, close),
                    cmap,
                    arrayCap - arrayChars,
                  );
                  if (decoded.length > 0) {
                    arrayParts.push(decoded);
                    arrayChars += decoded.length;
                  }
                }
                j = close + 1;
              }
            }
          } else {
            j += 1;
          }
        }
        if (j < len && block.charAt(j) === "]") {
          const tail = block.slice(j + 1, j + 10).trimStart();
          if (tail.startsWith("TJ") && arrayParts.length > 0) {
            appendBlockPart(arrayParts.join(""));
          }
          i = j + 1;
          continue;
        }
        // Unclosed `[` — advance linearly past the scanned span so hostile inputs stay O(N).
        i = j;
        continue;
      }
      i += 1;
    }

    if (blockParts.length > 0) {
      const line = blockParts.join(" ").replace(/\s+/g, " ").trim();
      if (line.length > 0) {
        const slice = line.slice(0, budget.remaining);
        chunks.push(slice);
        budget.remaining -= slice.length + 1;
      }
    }
  }
};

const extractDeclaredStreamLength = (headerLookback: string): number | null => {
  const match = /\/Length\s+(\d{1,9})\b(?!\s+\d+\s+R\b)/.exec(headerLookback);
  if (match === null) {
    return null;
  }
  const parsed = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

/**
 * Extracts bounded plain text (up to `maxChars`, default 256 KB) from PDF
 * bytes by inspecting uncompressed and Flate-compressed content streams
 * (decompressing asynchronously on libuv's thread pool). Safely returns `""`
 * for encrypted, image-only, or malformed PDFs.
 */
export const extractPdfTextBounded = async (
  bytes: Uint8Array,
  maxChars: number = pdfMaxOutputChars,
): Promise<string> => {
  if (bytes.byteLength < 8) {
    return "";
  }
  const raw = latin1Decoder.decode(bytes);
  if (!raw.startsWith("%PDF-")) {
    return "";
  }
  // Never attempt to decrypt password-protected PDFs.
  if (raw.includes("/Encrypt")) {
    return "";
  }

  const decodedStreams: Array<{ readonly objNum: number | null; readonly text: string }> = [];
  const cmapsByObjNum = new Map<number, CMapTable>();
  const remainingCMapEntries = { count: pdfMaxTotalCMapEntries };
  let anonymousCMapKey = -1;
  let totalDecompressed = 0;
  let streamCount = 0;
  let cursor = 0;

  while (cursor < raw.length && streamCount < pdfMaxStreams) {
    const streamPos = findPdfKeyword(raw, "stream", cursor);
    if (streamPos < 0) {
      break;
    }
    const afterKeyword = streamPos + 6;
    let dataStart = afterKeyword;
    if (raw.charAt(dataStart) === "\r" && raw.charAt(dataStart + 1) === "\n") {
      dataStart += 2;
    } else if (raw.charAt(dataStart) === "\n") {
      dataStart += 1;
    } else {
      cursor = afterKeyword;
      continue;
    }

    const endStreamPos = raw.indexOf("endstream", dataStart);
    if (endStreamPos < 0) {
      break;
    }

    streamCount += 1;
    cursor = endStreamPos + 9;

    // Slice the bounded lookback window first so `lastIndexOf` stays strictly O(1) per stream.
    const minLookback = Math.max(0, streamPos - 512);
    const searchBase = Math.max(0, minLookback - 9);
    const lookbackWindow = raw.slice(searchBase, streamPos);
    const relEndObj = lookbackWindow.lastIndexOf("endobj");
    const relEndStream = lookbackWindow.lastIndexOf("endstream");
    const lookbackStart = Math.max(
      minLookback,
      relEndObj >= 0 ? searchBase + relEndObj + 6 : 0,
      relEndStream >= 0 ? searchBase + relEndStream + 9 : 0,
    );
    const headerLookback = raw.slice(lookbackStart, streamPos);
    const isFlate = headerLookback.includes("/FlateDecode");
    const isImage =
      headerLookback.includes("/Subtype /Image") || headerLookback.includes("/Subtype/Image");
    if (isImage) {
      continue;
    }

    // Prefer the stream dictionary's declared `/Length` so binary Flate payloads
    // ending in `0x0a` / `0x0d` checksum bytes are never truncated.
    const declaredLength = extractDeclaredStreamLength(headerLookback);
    let dataEnd: number;
    let strippedOneEol = false;
    if (declaredLength !== null && dataStart + declaredLength <= endStreamPos) {
      dataEnd = dataStart + declaredLength;
    } else {
      dataEnd = endStreamPos;
      if (
        dataEnd >= dataStart + 2 &&
        raw.charAt(dataEnd - 2) === "\r" &&
        raw.charAt(dataEnd - 1) === "\n"
      ) {
        dataEnd -= 2;
        strippedOneEol = true;
      } else if (
        dataEnd > dataStart &&
        (raw.charAt(dataEnd - 1) === "\n" || raw.charAt(dataEnd - 1) === "\r")
      ) {
        dataEnd -= 1;
        strippedOneEol = true;
      }
    }
    const slice = bytes.subarray(dataStart, dataEnd);
    if (slice.byteLength === 0) {
      continue;
    }

    let text: string;
    if (isFlate) {
      const remainingTotal = pdfMaxTotalUncompressedBytes - totalDecompressed;
      if (remainingTotal <= 0) {
        break;
      }
      const cap = Math.min(pdfMaxStreamUncompressedBytes, remainingTotal);
      let inflated: Buffer | null = null;
      try {
        inflated = await inflateAsync(slice, { maxOutputLength: cap });
      } catch {
        if (strippedOneEol && endStreamPos > dataEnd) {
          try {
            inflated = await inflateAsync(bytes.subarray(dataStart, endStreamPos), {
              maxOutputLength: cap,
            });
          } catch {
            inflated = null;
          }
        }
      }
      if (inflated === null) {
        // Charge the stream cap so repeated decompression bombs cannot exceed the global budget.
        totalDecompressed += cap;
        continue;
      }
      totalDecompressed += inflated.byteLength;
      text = latin1Decoder.decode(inflated);
    } else {
      if (slice.byteLength > pdfMaxStreamUncompressedBytes) {
        continue;
      }
      text = raw.slice(dataStart, dataEnd);
    }

    const streamObjNum = extractEnclosingObjNum(headerLookback);
    if (text.includes("beginbfchar") || text.includes("beginbfrange")) {
      const table = parseCMapTable(text, remainingCMapEntries);
      if (table !== null) {
        if (streamObjNum !== null) {
          cmapsByObjNum.set(streamObjNum, table);
        } else {
          cmapsByObjNum.set(anonymousCMapKey, table);
          anonymousCMapKey -= 1;
        }
      }
    }
    if (text.includes("BT") && text.includes("ET")) {
      decodedStreams.push({ objNum: streamObjNum, text });
    }
  }

  const fontContext = buildPdfFontCMapContext(raw, cmapsByObjNum);

  const chunks: Array<string> = [];
  const budget = { remaining: Math.max(0, Math.min(maxChars, pdfMaxOutputChars)) };
  for (const stream of decodedStreams) {
    if (budget.remaining <= 0) {
      break;
    }
    const streamFonts =
      (stream.objNum !== null ? fontContext.byStreamObjNum.get(stream.objNum) : undefined) ??
      fontContext.byFontName;
    extractTextFromContentStream(
      stream.text,
      streamFonts,
      fontContext.fallbackSingleCMap,
      chunks,
      budget,
    );
  }

  return chunks.join("\n").slice(0, maxChars);
};
