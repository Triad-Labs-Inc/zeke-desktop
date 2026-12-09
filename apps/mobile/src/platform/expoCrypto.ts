import * as Crypto from "expo-crypto";
import type { CryptoProvider } from "../lib/pkce.ts";

/** The phone's secure randomness and SHA-256, for PKCE. */
export const expoCrypto: CryptoProvider = {
  randomBytes: (length) => Crypto.getRandomBytes(length),
  sha256: async (bytes) =>
    new Uint8Array(
      // `digest` wants bytes over a plain `ArrayBuffer`; a copy is one.
      await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, Uint8Array.from(bytes)),
    ),
};
