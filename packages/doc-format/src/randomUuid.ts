/**
 * A random RFC 4122 version 4 id. Hermes on older iPhones has
 * `crypto.getRandomValues` (the app installs it from `expo-crypto`) but
 * not always `crypto.randomUUID`, so this builds one from random bytes
 * there; `Math.random` stands in only where neither exists.
 */
export const randomUuid = (): string => {
  // Read structurally: not every build's types name the Web Crypto API.
  const webCrypto: unknown = Reflect.get(globalThis, "crypto");
  const methodOf = (name: string): unknown =>
    typeof webCrypto === "object" && webCrypto !== null ? Reflect.get(webCrypto, name) : undefined;
  const randomUUID = methodOf("randomUUID");
  if (typeof randomUUID === "function") {
    return String(Reflect.apply(randomUUID, webCrypto, []));
  }
  const bytes = new Uint8Array(16);
  const getRandomValues = methodOf("getRandomValues");
  if (typeof getRandomValues === "function") {
    Reflect.apply(getRandomValues, webCrypto, [bytes]);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  // The version (4) and the RFC 4122 variant bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
