/**
 * Base64url without padding, and the UTF-8 decoding a sign-in code needs.
 *
 * React Native has no `Buffer`, and Hermes's `atob` works on binary strings,
 * not bytes, so these few lines stand in for both. They import nothing, so
 * Vitest runs them on Node exactly as the app runs them on the phone.
 */

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const valueOf = new Map(alphabet.split("").map((character, index) => [character, index]));

/** `bytes` as base64url without `=` padding (RFC 4648 §5), as PKCE wants it. */
export const base64UrlEncode = (bytes: Uint8Array): string => {
  let text = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const chunk = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    text += alphabet[(chunk >> 18) & 63];
    text += alphabet[(chunk >> 12) & 63];
    if (second !== undefined) {
      text += alphabet[(chunk >> 6) & 63];
    }
    if (third !== undefined) {
      text += alphabet[chunk & 63];
    }
  }
  return text;
};

/**
 * The bytes of base64url `text`, with or without `=` padding, or
 * `undefined` when it is not base64url: another character, a length no
 * encoding has, or padding that does not fit.
 */
export const base64UrlDecode = (text: string): Uint8Array | undefined => {
  const unpadded = text.replace(/={1,2}$/, "");
  if (text.length !== unpadded.length && text.length % 4 !== 0) {
    return undefined;
  }
  if (unpadded.length % 4 === 1) {
    return undefined;
  }
  const bytes: Array<number> = [];
  let buffer = 0;
  let bits = 0;
  for (const character of unpadded) {
    const value = valueOf.get(character);
    if (value === undefined) {
      return undefined;
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
};

/** `text` as UTF-8 bytes. */
export const utf8Encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/**
 * `bytes` read as UTF-8, or `undefined` when they are not valid UTF-8.
 * Written out rather than `TextDecoder`, which not every Hermes build has.
 */
export const utf8Decode = (bytes: Uint8Array): string | undefined => {
  let text = "";
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index] ?? 0;
    let codePoint: number;
    let length: number;
    if (first < 0x80) {
      codePoint = first;
      length = 1;
    } else if (first >= 0xc2 && first < 0xe0) {
      codePoint = first & 0x1f;
      length = 2;
    } else if (first >= 0xe0 && first < 0xf0) {
      codePoint = first & 0x0f;
      length = 3;
    } else if (first >= 0xf0 && first < 0xf5) {
      codePoint = first & 0x07;
      length = 4;
    } else {
      return undefined;
    }
    for (let offset = 1; offset < length; offset += 1) {
      const next = bytes[index + offset];
      if (next === undefined || (next & 0xc0) !== 0x80) {
        return undefined;
      }
      codePoint = (codePoint << 6) | (next & 0x3f);
    }
    const tooLong = (length === 3 && codePoint < 0x800) || (length === 4 && codePoint < 0x10000);
    const surrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
    if (tooLong || surrogate || codePoint > 0x10ffff) {
      return undefined;
    }
    text += String.fromCodePoint(codePoint);
    index += length;
  }
  return text;
};
