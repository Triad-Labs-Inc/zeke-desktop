import { canonicalJsonStringify } from "@zeke/shared/studioState";

/** A short fingerprint (cyrb53) of `text`. */
const fingerprintOf = (text: string): string => {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${(b >>> 0).toString(36)}.${(a >>> 0).toString(36)}`;
};

/** A short fingerprint of a JSON value, the same whatever the order of its keys. */
export const contentMark = (value: unknown): string => fingerprintOf(canonicalJsonStringify(value));
