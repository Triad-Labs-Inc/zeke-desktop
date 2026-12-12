import * as Crypto from "expo-crypto";

/**
 * What Metro serves for `lib0/webcrypto` (see `metro.config.js`). lib0's
 * own `react-native` build of it loads `isomorphic-webcrypto`, which the
 * app does not bundle; Yjs only draws random client ids from it, through
 * `getRandomValues`, which `expo-crypto` gives from iOS's secure source.
 * Nothing the app runs needs `subtle`, so its methods say so loudly if
 * that ever changes. It is a plain object, not a `Proxy`, so it never
 * reads as a promise (`then`) or answers a property it does not have.
 */

type IntegerArray =
  Int8Array | Uint8Array | Uint8ClampedArray | Int16Array | Uint16Array | Int32Array | Uint32Array;

export const getRandomValues = <T extends IntegerArray>(array: T): T =>
  Crypto.getRandomValues(array);

const unavailable = (): never => {
  throw new Error("crypto.subtle is not available in the iPhone app.");
};

export const subtle = Object.freeze({
  decrypt: unavailable,
  deriveBits: unavailable,
  deriveKey: unavailable,
  digest: unavailable,
  encrypt: unavailable,
  exportKey: unavailable,
  generateKey: unavailable,
  importKey: unavailable,
  sign: unavailable,
  unwrapKey: unavailable,
  verify: unavailable,
  wrapKey: unavailable,
});
