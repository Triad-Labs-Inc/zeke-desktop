// Read structurally: not every build's types name the Web Crypto API.
const cryptoMethod = (name: string): ((...args: ReadonlyArray<unknown>) => unknown) | undefined => {
  const webCrypto: unknown = Reflect.get(globalThis, "crypto");
  if (typeof webCrypto !== "object" || webCrypto === null) return undefined;
  const method: unknown = Reflect.get(webCrypto, name);
  return typeof method === "function"
    ? (...args): unknown => Reflect.apply(method, webCrypto, args)
    : undefined;
};

/** `length` random bytes; from `Math.random` only where there is no `crypto.getRandomValues`. */
export const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  const getRandomValues = cryptoMethod("getRandomValues");
  if (getRandomValues !== undefined) {
    getRandomValues(bytes);
  } else {
    for (let index = 0; index < length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
};

/**
 * A random RFC 4122 version 4 id. Hermes on older iPhones has
 * `crypto.getRandomValues` (the app installs it from `expo-crypto`) but
 * not always `crypto.randomUUID`, so this builds one from random bytes
 * there; `Math.random` stands in only where neither exists.
 */
export const randomUuid = (): string => {
  const randomUUID = cryptoMethod("randomUUID");
  if (randomUUID !== undefined) {
    return String(randomUUID());
  }
  const bytes = randomBytes(16);
  // The version (4) and the RFC 4122 variant bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
