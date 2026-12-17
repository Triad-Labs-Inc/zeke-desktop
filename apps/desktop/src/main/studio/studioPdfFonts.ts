/**
 * Bounded PDF `ToUnicode` CMap parser and per-page `/Resources /Font` resolver
 * used by `studioPdfText.ts`. Keeps font mappings isolated per page/content
 * stream so multiple pages reusing `/F1` with distinct fonts never collide.
 */

export const pdfMaxTotalCMapEntries = 16_384;
const pdfMaxCMapSrcHexLen = 8;
const pdfMaxCMapDstHexLen = 16;
const pdfMaxFontDicts = 256;
const pdfMaxFontDictBytes = 8 * 1024;
const pdfMaxToUnicodeRefs = 1_024;

export interface CMapTable {
  readonly charMap: Map<string, string>;
  readonly codeLengths: ReadonlyArray<number>;
}

export interface PdfFontCMapContext {
  readonly byStreamObjNum: ReadonlyMap<number, ReadonlyMap<string, CMapTable | null>>;
  readonly byFontName: ReadonlyMap<string, CMapTable | null>;
  readonly fallbackSingleCMap: CMapTable | null;
}

export const isPdfWordChar = (ch: string): boolean => {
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

export const findPdfKeyword = (text: string, keyword: string, fromIndex: number): number => {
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

export const parseCMapTable = (
  text: string,
  remainingEntries: { count: number },
): CMapTable | null => {
  if (remainingEntries.count <= 0) {
    return null;
  }
  const charMap = new Map<string, string>();
  if (text.includes("beginbfchar")) {
    forEachMarkerBlock(text, "beginbfchar", "endbfchar", (body) => {
      const pairRegex = /<([0-9A-Fa-f]{2,8})>\s*<([0-9A-Fa-f]{2,16})>/g;
      for (const pair of body.matchAll(pairRegex)) {
        if (remainingEntries.count <= 0) {
          return false;
        }
        const src = (pair[1] ?? "").toUpperCase();
        if (src.length < 2 || src.length > pdfMaxCMapSrcHexLen || src.length % 2 !== 0) {
          continue;
        }
        const dst = parseHexUnicode(pair[2] ?? "");
        if (dst.length > 0) {
          if (!charMap.has(src)) {
            remainingEntries.count -= 1;
          }
          charMap.set(src, dst);
        }
      }
      return true;
    });
  }

  if (remainingEntries.count > 0 && text.includes("beginbfrange")) {
    forEachMarkerBlock(text, "beginbfrange", "endbfrange", (body) => {
      const rangeRegex =
        /<([0-9A-Fa-f]{2,8})>\s*<([0-9A-Fa-f]{2,8})>\s*(?:<([0-9A-Fa-f]{2,32})>|\[([^[\]]{0,16384})\])/g;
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
        if (
          Number.isNaN(startCode) ||
          Number.isNaN(endCode) ||
          endCode < startCode ||
          endCode - startCode > 512
        ) {
          continue;
        }
        const dstArrayBody = range[4];
        if (dstArrayBody !== undefined) {
          let code = startCode;
          for (const item of dstArrayBody.matchAll(/<([0-9A-Fa-f]{2,32})>/g)) {
            if (code > endCode) {
              break;
            }
            if (remainingEntries.count <= 0) {
              return false;
            }
            const dst = parseHexUnicode(item[1] ?? "");
            if (dst.length > 0) {
              const key = code.toString(16).toUpperCase().padStart(startHex.length, "0");
              if (!charMap.has(key)) {
                remainingEntries.count -= 1;
              }
              charMap.set(key, dst);
            }
            code += 1;
          }
          continue;
        }
        const dstStart = Number.parseInt(range[3] ?? "", 16);
        if (Number.isNaN(dstStart)) {
          continue;
        }
        for (let code = startCode; code <= endCode; code += 1) {
          if (remainingEntries.count <= 0) {
            return false;
          }
          const key = code.toString(16).toUpperCase().padStart(startHex.length, "0");
          const cp = dstStart + (code - startCode);
          if (cp >= 0x20 && cp <= 0xffff) {
            if (!charMap.has(key)) {
              remainingEntries.count -= 1;
            }
            charMap.set(key, String.fromCharCode(cp));
          }
        }
      }
      return true;
    });
  }

  if (charMap.size === 0) {
    return null;
  }
  return {
    charMap,
    codeLengths: Array.from(new Set(Array.from(charMap.keys(), (k) => k.length))).toSorted(
      (a, b) => b - a,
    ),
  };
};

export const extractEnclosingObjNum = (headerLookback: string): number | null => {
  const matches = headerLookback.matchAll(/\b(\d{1,9})\s+\d{1,5}\s+obj\b/g);
  let lastNum: number | null = null;
  for (const match of matches) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isSafeInteger(parsed)) {
      lastNum = parsed;
    }
  }
  return lastNum;
};

const scanBalancedPdfDict = (
  raw: string,
  dictOpen: number,
  maxBytes: number,
): { readonly body: string; readonly end: number } => {
  let depth = 0;
  let scan = dictOpen;
  const scanEnd = Math.min(raw.length, dictOpen + maxBytes);
  while (scan < scanEnd) {
    if (raw.charAt(scan) === "<" && raw.charAt(scan + 1) === "<") {
      depth += 1;
      scan += 2;
    } else if (raw.charAt(scan) === ">" && raw.charAt(scan + 1) === ">") {
      depth -= 1;
      scan += 2;
      if (depth <= 0) {
        break;
      }
    } else {
      scan += 1;
    }
  }
  return {
    body: raw.slice(dictOpen + 2, Math.max(dictOpen + 2, scan - 2)),
    end: scan,
  };
};

const parseFontDictEntries = (
  dictBody: string,
  fontObjToCMapObj: ReadonlyMap<number, number>,
  cmapsByObjNum: ReadonlyMap<number, CMapTable>,
): Map<string, CMapTable | null> => {
  const map = new Map<string, CMapTable | null>();
  const entryRegex = /\/([A-Za-z0-9_.+-]{1,64})\s+(\d{1,9})\s+\d{1,5}\s+R\b/g;
  for (const match of dictBody.matchAll(entryRegex)) {
    const fontName = match[1] ?? "";
    const fontObjNum = Number.parseInt(match[2] ?? "", 10);
    if (fontName.length === 0 || !Number.isSafeInteger(fontObjNum)) {
      continue;
    }
    const cmapObj = fontObjToCMapObj.get(fontObjNum);
    const cmap = cmapObj !== undefined ? (cmapsByObjNum.get(cmapObj) ?? null) : null;
    map.set(fontName, cmap);
  }
  return map;
};

const extractInlineFontMap = (
  body: string,
  fontObjToCMapObj: ReadonlyMap<number, number>,
  cmapsByObjNum: ReadonlyMap<number, CMapTable>,
): Map<string, CMapTable | null> | null => {
  const fontPos = findPdfKeyword(body, "/Font", 0);
  if (fontPos < 0) {
    return null;
  }
  let pos = fontPos + 5;
  while (pos < body.length && pos < fontPos + 24 && body.charAt(pos) <= " ") {
    pos += 1;
  }
  if (body.charAt(pos) !== "<" || body.charAt(pos + 1) !== "<") {
    return null;
  }
  const { body: dictBody } = scanBalancedPdfDict(body, pos, pdfMaxFontDictBytes);
  return parseFontDictEntries(dictBody, fontObjToCMapObj, cmapsByObjNum);
};

/**
 * Scans bounded `/ToUnicode`, `/Font`, and `/Type /Page` dictionaries in linear
 * time so each page's `/Contents` stream resolves `/F1`, `/F2`, ... through
 * that page's own `/Resources /Font` map (never colliding across pages).
 */
export const buildPdfFontCMapContext = (
  raw: string,
  cmapsByObjNum: ReadonlyMap<number, CMapTable>,
): PdfFontCMapContext => {
  if (cmapsByObjNum.size === 0) {
    return { byStreamObjNum: new Map(), byFontName: new Map(), fallbackSingleCMap: null };
  }
  const fontObjToCMapObj = new Map<number, number>();

  let tuCursor = 0;
  let toUnicodeScanned = 0;
  while (tuCursor < raw.length && toUnicodeScanned < pdfMaxToUnicodeRefs) {
    const pos = raw.indexOf("/ToUnicode", tuCursor);
    if (pos < 0) {
      break;
    }
    toUnicodeScanned += 1;
    tuCursor = pos + 10;
    const after = raw.slice(tuCursor, tuCursor + 32);
    const refMatch = /^\s+(\d{1,9})\s+\d{1,5}\s+R\b/.exec(after);
    if (refMatch === null) {
      continue;
    }
    const cmapObjNum = Number.parseInt(refMatch[1] ?? "", 10);
    const minLookback = Math.max(0, pos - 1024);
    const searchBase = Math.max(0, minLookback - 9);
    const lookbackWindow = raw.slice(searchBase, pos);
    const relEndObj = lookbackWindow.lastIndexOf("endobj");
    const lookbackStart = Math.max(minLookback, relEndObj >= 0 ? searchBase + relEndObj + 6 : 0);
    const objNum = extractEnclosingObjNum(raw.slice(lookbackStart, pos));
    if (objNum !== null && Number.isSafeInteger(cmapObjNum)) {
      fontObjToCMapObj.set(objNum, cmapObjNum);
    }
  }

  const byFontName = new Map<string, CMapTable | null>();
  const fontMapByObjNum = new Map<number, ReadonlyMap<string, CMapTable | null>>();
  let fontCursor = 0;
  let fontDictsScanned = 0;
  while (fontCursor < raw.length && fontDictsScanned < pdfMaxFontDicts) {
    const pos = raw.indexOf("/Font", fontCursor);
    if (pos < 0) {
      break;
    }
    fontCursor = pos + 5;
    if (isPdfWordChar(raw.charAt(fontCursor))) {
      continue;
    }
    let dictOpen = fontCursor;
    while (dictOpen < raw.length && dictOpen < fontCursor + 16 && raw.charAt(dictOpen) <= " ") {
      dictOpen += 1;
    }
    if (raw.charAt(dictOpen) !== "<" || raw.charAt(dictOpen + 1) !== "<") {
      continue;
    }
    fontDictsScanned += 1;
    const { body: dictBody, end } = scanBalancedPdfDict(raw, dictOpen, pdfMaxFontDictBytes);
    fontCursor = end;

    const localMap = parseFontDictEntries(dictBody, fontObjToCMapObj, cmapsByObjNum);
    const minLookback = Math.max(0, pos - 1024);
    const searchBase = Math.max(0, minLookback - 9);
    const lookbackWindow = raw.slice(searchBase, pos);
    const relEndObj = lookbackWindow.lastIndexOf("endobj");
    const lookbackStart = Math.max(minLookback, relEndObj >= 0 ? searchBase + relEndObj + 6 : 0);
    const ownerObjNum = extractEnclosingObjNum(raw.slice(lookbackStart, pos));
    if (ownerObjNum !== null && localMap.size > 0) {
      fontMapByObjNum.set(ownerObjNum, localMap);
    }

    for (const [fontName, cmap] of localMap) {
      if (!byFontName.has(fontName) || cmap !== null) {
        byFontName.set(fontName, cmap);
      }
    }
  }

  const resourcesRefToFontRef = new Map<number, number>();
  const objHeaderRegex = /\b(\d{1,9})\s+\d{1,5}\s+obj\b/g;
  const pageBodies: Array<string> = [];
  let objScanned = 0;
  for (const match of raw.matchAll(objHeaderRegex)) {
    if (objScanned >= pdfMaxToUnicodeRefs) {
      break;
    }
    objScanned += 1;
    const objNum = Number.parseInt(match[1] ?? "", 10);
    const bodyStart = (match.index ?? 0) + match[0].length;
    const endObjPos = raw.indexOf("endobj", bodyStart);
    if (!Number.isSafeInteger(objNum) || endObjPos < 0) {
      continue;
    }
    const boundedEnd = Math.min(endObjPos, bodyStart + pdfMaxFontDictBytes);
    const objBody = raw.slice(bodyStart, boundedEnd);
    if (objBody.includes("stream")) {
      continue;
    }
    if (/\/Type\s*\/Page\b(?!s\b)/.test(objBody)) {
      pageBodies.push(objBody);
      continue;
    }
    const indirectFontRef = /\/Font\s+(\d{1,9})\s+\d{1,5}\s+R\b/.exec(objBody);
    if (indirectFontRef !== null) {
      const targetFontObj = Number.parseInt(indirectFontRef[1] ?? "", 10);
      if (Number.isSafeInteger(targetFontObj)) {
        resourcesRefToFontRef.set(objNum, targetFontObj);
      }
      continue;
    }
    if (!fontMapByObjNum.has(objNum)) {
      const dictOpen = objBody.indexOf("<<");
      if (dictOpen >= 0 && !objBody.includes("/Type")) {
        const { body: dictBody } = scanBalancedPdfDict(objBody, dictOpen, pdfMaxFontDictBytes);
        const parsed = parseFontDictEntries(dictBody, fontObjToCMapObj, cmapsByObjNum);
        if (parsed.size > 0) {
          fontMapByObjNum.set(objNum, parsed);
        }
      }
    }
  }

  const byStreamObjNum = new Map<number, ReadonlyMap<string, CMapTable | null>>();
  for (const pageBody of pageBodies) {
    let pageFontMap: ReadonlyMap<string, CMapTable | null> | null = extractInlineFontMap(
      pageBody,
      fontObjToCMapObj,
      cmapsByObjNum,
    );
    if (pageFontMap === null) {
      const directFontRef = /\/Font\s+(\d{1,9})\s+\d{1,5}\s+R\b/.exec(pageBody);
      if (directFontRef !== null) {
        const refNum = Number.parseInt(directFontRef[1] ?? "", 10);
        pageFontMap = fontMapByObjNum.get(refNum) ?? null;
      }
    }
    if (pageFontMap === null) {
      const resRef = /\/Resources\s+(\d{1,9})\s+\d{1,5}\s+R\b/.exec(pageBody);
      if (resRef !== null) {
        const resNum = Number.parseInt(resRef[1] ?? "", 10);
        const directFromRes = fontMapByObjNum.get(resNum);
        if (directFromRes !== undefined) {
          pageFontMap = directFromRes;
        } else {
          const indirectFontNum = resourcesRefToFontRef.get(resNum);
          if (indirectFontNum !== undefined) {
            pageFontMap = fontMapByObjNum.get(indirectFontNum) ?? null;
          }
        }
      }
    }
    if (pageFontMap === null) {
      continue;
    }

    const contentStreamNums: Array<number> = [];
    const singleContent = /\/Contents\s+(\d{1,9})\s+\d{1,5}\s+R\b/.exec(pageBody);
    if (singleContent !== null) {
      const n = Number.parseInt(singleContent[1] ?? "", 10);
      if (Number.isSafeInteger(n)) {
        contentStreamNums.push(n);
      }
    } else {
      const arrayContent = /\/Contents\s*\[([^\]]{1,2048})\]/.exec(pageBody);
      if (arrayContent !== null) {
        const inner = arrayContent[1] ?? "";
        for (const ref of inner.matchAll(/(\d{1,9})\s+\d{1,5}\s+R\b/g)) {
          const n = Number.parseInt(ref[1] ?? "", 10);
          if (Number.isSafeInteger(n)) {
            contentStreamNums.push(n);
          }
        }
      }
    }
    for (const streamNum of contentStreamNums) {
      byStreamObjNum.set(streamNum, pageFontMap);
    }
  }

  const fallbackSingleCMap =
    byFontName.size === 0 && byStreamObjNum.size === 0 && cmapsByObjNum.size === 1
      ? (cmapsByObjNum.values().next().value ?? null)
      : null;

  return { byStreamObjNum, byFontName, fallbackSingleCMap };
};
