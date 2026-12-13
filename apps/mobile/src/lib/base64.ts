/**
 * Standard, padded base64 (`+/`) without `Buffer` or `btoa`: plain ES2022,
 * so Hermes and the doc editor's WebView bundle run the same code. Yjs
 * updates cross the WebView bridge this way, and images become `data:`
 * addresses with it.
 */

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const decodeTable = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < alphabet.length; index += 1) {
    table[alphabet.charCodeAt(index)] = index;
  }
  return table;
})();

/** How many characters one `String.fromCharCode` call takes: under every engine's argument limit. */
const chunkSize = 0x2000;

/** Standard base64 (`+/`, padded) of `bytes`. */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  const parts: Array<string> = [];
  const codes: Array<number> = [];
  const full = bytes.length - (bytes.length % 3);
  for (let index = 0; index < full; index += 3) {
    const triple = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    codes.push(
      alphabet.charCodeAt(triple >> 18),
      alphabet.charCodeAt((triple >> 12) & 63),
      alphabet.charCodeAt((triple >> 6) & 63),
      alphabet.charCodeAt(triple & 63),
    );
    if (codes.length >= chunkSize) {
      parts.push(String.fromCharCode(...codes));
      codes.length = 0;
    }
  }
  const rest = bytes.length - full;
  if (rest === 1) {
    const value = bytes[full]!;
    codes.push(alphabet.charCodeAt(value >> 2), alphabet.charCodeAt((value & 3) << 4), 61, 61);
  } else if (rest === 2) {
    const value = (bytes[full]! << 8) | bytes[full + 1]!;
    codes.push(
      alphabet.charCodeAt(value >> 10),
      alphabet.charCodeAt((value >> 4) & 63),
      alphabet.charCodeAt((value & 15) << 2),
      61,
    );
  }
  parts.push(String.fromCharCode(...codes));
  return parts.join("");
};

/** The bytes of standard, padded base64; `undefined` for anything else. */
export const base64ToBytes = (text: string): Uint8Array | undefined => {
  if (text.length % 4 !== 0) {
    return undefined;
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let out = 0;
  for (let index = 0; index < text.length; index += 4) {
    const last = index + 4 === text.length;
    let value = 0;
    for (let offset = 0; offset < 4; offset += 1) {
      const code = text.charCodeAt(index + offset);
      const padded = code === 61 && last && offset >= 4 - padding;
      const digit = padded ? 0 : code < 128 ? decodeTable[code]! : -1;
      if (digit < 0) {
        return undefined;
      }
      value = (value << 6) | digit;
    }
    bytes[out] = value >> 16;
    if (out + 1 < bytes.length) bytes[out + 1] = (value >> 8) & 255;
    if (out + 2 < bytes.length) bytes[out + 2] = value & 255;
    out += 3;
  }
  return bytes;
};

/**
 * Looks like standard, padded base64, without decoding it: a run of one
 * character class (no backtracking on a long snapshot), then up to two `=`.
 * Its receiver decodes it, refusing what still is not.
 */
const base64Shape = /^[A-Za-z0-9+/]*={0,2}$/;

export const isBase64 = (value: unknown): value is string =>
  typeof value === "string" && value.length % 4 === 0 && base64Shape.test(value);
