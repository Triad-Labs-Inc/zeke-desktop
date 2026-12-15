import { promisify } from "node:util";
import { inflate } from "node:zlib";

const inflateAsync = promisify(inflate);

/**
 * Pure-TypeScript bounded PDF plain-text extractor for Studio's local FTS5
 * search index. Runs entirely inside the main-process background indexer with
 * strict stream count, decompression, and linear-time parsing caps — never
 * imports `pdfjs-dist` (which is restricted to `renderer/lib/pdf.ts` and
 * `lib/pdfWorker.ts`).
 */

const pdfMaxStreams = 256;
const pdfMaxStreamUncompressedBytes = 4 * 1024 * 1024;
const pdfMaxTotalUncompressedBytes = 16 * 1024 * 1024;
const pdfMaxOutputChars = 256 * 1024;
const pdfMaxCMapEntries = 16_384;
const pdfMaxCMapSrcHexLen = 8;
const pdfMaxCMapDstHexLen = 16;

interface CMapTable {
  readonly charMap: Map<string, string>;
  readonly codeLengths: ReadonlyArray<number>;
}

const latin1Decoder = new TextDecoder("latin1");

const isPdfWordChar = (ch: string): boolean => {
  if (ch.length === 0) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
};

const findPdfKeyword = (text: string, keyword: string, fromIndex: number): number => {
  let pos = fromIndex;
  const kwLen = keyword.length;
  const textLen = text.length;
  while (pos < textLen) {
    const found = text.indexOf(keyword, pos);
    if (found < 0) {
      return -1;
    }
    const beforeOk = found === 0 || !isPdfWordChar(text.charAt(found - 1));
    const afterIdx = found + kwLen;
    const afterOk = afterIdx >= textLen || !isPdfWordChar(text.charAt(afterIdx));
    if (beforeOk && afterOk) {
      return found;
    }
    pos = found + kwLen;
  }
  return -1;
};

const forEachMarkerBlock = (
  text: string,
  startMarker: string,
  endMarker: string,
  visit: (body: string) => boolean,
) => {
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(startMarker, cursor);
    if (start < 0) {
      break;
    }
    const bodyStart = start + startMarker.length;
    const end = text.indexOf(endMarker, bodyStart);
    if (end < 0) {
      break;
    }
    cursor = end + endMarker.length;
    if (!visit(text.slice(bodyStart, end))) {
      break;
    }
  }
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

  // Try ToUnicode CMap lookup when available.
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

const decodePdfLiteralString = (
  input: string,
  startParen: number,
  maxChars: number,
): { text: string; end: number } => {
  let out = "";
  let depth = 1;
  let i = startParen + 1;
  const len = input.length;

  while (i < len && depth > 0) {
    const ch = input.charAt(i);
    if (ch === "\\") {
      i += 1;
      if (i >= len) {
        break;
      }
      const esc = input.charAt(i);
      if (esc === "n" || esc === "r" || esc === "t") {
        if (out.length < maxChars) {
          out += " ";
        }
        i += 1;
      } else if (esc === "b" || esc === "f") {
        i += 1;
      } else if (esc === "(" || esc === ")" || esc === "\\") {
        if (out.length < maxChars) {
          out += esc;
        }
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
        if (out.length < maxChars) {
          const code = Number.parseInt(oct, 8) & 0xff;
          if (code >= 0x20) {
            out += String.fromCharCode(code);
          } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
            out += " ";
          }
        }
        i += oct.length;
      } else {
        if (out.length < maxChars) {
          out += esc;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "(") {
      depth += 1;
      if (out.length < maxChars) {
        out += ch;
      }
    } else if (ch === ")") {
      depth -= 1;
      if (depth > 0 && out.length < maxChars) {
        out += ch;
      }
    } else if (out.length < maxChars) {
      out += ch;
    }
    i += 1;
  }

  return { text: out, end: i };
};

const parseHexUnicode = (hex: string): string => {
  const cleaned = hex.replace(/\s+/g, "");
  if (cleaned.length < 2 || cleaned.length > pdfMaxCMapDstHexLen || cleaned.length % 2 !== 0) {
    return "";
  }
  if (cleaned.length <= 4) {
    const cp = Number.parseInt(cleaned, 16);
    return !Number.isNaN(cp) && cp >= 0x20 ? String.fromCharCode(cp) : cp === 0x09 ? " " : "";
  }
  let out = "";
  for (let i = 0; i + 3 < cleaned.length; i += 4) {
    const cp = Number.parseInt(cleaned.slice(i, i + 4), 16);
    if (!Number.isNaN(cp) && cp >= 0x20) {
      out += String.fromCharCode(cp);
    }
  }
  return out;
};

const collectCMapEntries = (text: string, charMap: Map<string, string>) => {
  if (charMap.size >= pdfMaxCMapEntries) {
    return;
  }
  if (text.includes("beginbfchar")) {
    forEachMarkerBlock(text, "beginbfchar", "endbfchar", (body) => {
      const pairRegex = /<([0-9A-Fa-f]{2,8})>\s*<([0-9A-Fa-f]{2,16})>/g;
      for (const pair of body.matchAll(pairRegex)) {
        if (charMap.size >= pdfMaxCMapEntries) {
          return false;
        }
        const src = (pair[1] ?? "").toUpperCase();
        if (src.length < 2 || src.length > pdfMaxCMapSrcHexLen || src.length % 2 !== 0) {
          continue;
        }
        const dst = parseHexUnicode(pair[2] ?? "");
        if (dst.length > 0) {
          charMap.set(src, dst);
        }
      }
      return true;
    });
  }

  if (charMap.size < pdfMaxCMapEntries && text.includes("beginbfrange")) {
    forEachMarkerBlock(text, "beginbfrange", "endbfrange", (body) => {
      const rangeRegex = /<([0-9A-Fa-f]{2,8})>\s*<([0-9A-Fa-f]{2,8})>\s*<([0-9A-Fa-f]{2,8})>/g;
      for (const range of body.matchAll(rangeRegex)) {
        const startHex = (range[1] ?? "").toUpperCase();
        const endHex = (range[2] ?? "").toUpperCase();
        if (
          startHex.length !== endHex.length ||
          startHex.length < 2 ||
          startHex.length > pdfMaxCMapSrcHexLen ||
          startHex.length % 2 !== 0
        ) {
          continue;
        }
        const startCode = Number.parseInt(startHex, 16);
        const endCode = Number.parseInt(endHex, 16);
        const dstStart = Number.parseInt(range[3] ?? "", 16);
        if (
          Number.isNaN(startCode) ||
          Number.isNaN(endCode) ||
          Number.isNaN(dstStart) ||
          endCode < startCode ||
          endCode - startCode > 512
        ) {
          continue;
        }
        for (let code = startCode; code <= endCode; code += 1) {
          if (charMap.size >= pdfMaxCMapEntries) {
            return false;
          }
          const key = code.toString(16).toUpperCase().padStart(startHex.length, "0");
          const cp = dstStart + (code - startCode);
          if (cp >= 0x20 && cp <= 0xffff) {
            charMap.set(key, String.fromCharCode(cp));
          }
        }
      }
      return true;
    });
  }
};

const extractTextFromContentStream = (
  content: string,
  cmap: CMapTable | null,
  chunks: Array<string>,
  budget: { remaining: number },
) => {
  if (budget.remaining <= 0) {
    return;
  }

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
      if (ch === "(") {
        const decoded = decodePdfLiteralString(block, i, budget.remaining - blockChars);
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
              appendBlockPart(decodePdfHexToString(hex, cmap, budget.remaining - blockChars));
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
        while (j < len && block.charAt(j) !== "]") {
          const itemCh = block.charAt(j);
          if (itemCh === "(") {
            const decoded = decodePdfLiteralString(block, j, Math.max(0, arrayCap - arrayChars));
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

/**
 * Extracts bounded plain text (up to `maxChars`, default 256 KB) from PDF
 * bytes by inspecting uncompressed and Flate-compressed content streams
 * (decompressing asynchronously on libuv's thread pool so Electron's main
 * thread stays responsive). Safely returns `""` for encrypted, image-only,
 * or malformed PDFs.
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

  const decodedStreams: Array<string> = [];
  const charMap = new Map<string, string>();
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

    let dataEnd = endStreamPos;
    while (
      dataEnd > dataStart &&
      (raw.charAt(dataEnd - 1) === "\n" || raw.charAt(dataEnd - 1) === "\r")
    ) {
      dataEnd -= 1;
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
      try {
        const inflated = await inflateAsync(slice, { maxOutputLength: cap });
        totalDecompressed += inflated.byteLength;
        text = latin1Decoder.decode(inflated);
      } catch {
        // Charge the stream cap so repeated decompression bombs cannot exceed the global budget.
        totalDecompressed += cap;
        continue;
      }
    } else {
      if (slice.byteLength > pdfMaxStreamUncompressedBytes) {
        continue;
      }
      text = raw.slice(dataStart, dataEnd);
    }

    if (text.includes("beginbfchar") || text.includes("beginbfrange")) {
      collectCMapEntries(text, charMap);
    }
    if (text.includes("BT") && text.includes("ET")) {
      decodedStreams.push(text);
    }
  }

  const cmap: CMapTable | null =
    charMap.size > 0
      ? {
          charMap,
          codeLengths: Array.from(new Set(Array.from(charMap.keys(), (k) => k.length))).toSorted(
            (a, b) => b - a,
          ),
        }
      : null;

  const chunks: Array<string> = [];
  const budget = { remaining: Math.max(0, Math.min(maxChars, pdfMaxOutputChars)) };
  for (const streamText of decodedStreams) {
    if (budget.remaining <= 0) {
      break;
    }
    extractTextFromContentStream(streamText, cmap, chunks, budget);
  }

  return chunks.join("\n").slice(0, maxChars);
};
