import { Effect, Option, Redacted } from "effect";
import { type FcmSetUp, fcmSetUpOf } from "../src/push/fcmSetUp.ts";

/**
 * Throwaway FCM credentials for tests: an RSA 2048-bit key generated once
 * per process, never a real one, with synthetic IDs.
 */

export const testFcmProjectId = "zeke-test-12345";
export const testFcmClientEmail = "firebase-adminsdk-test@zeke-test-12345.iam.gserviceaccount.com";

const base64 = (bytes: ArrayBuffer) => {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

let cachedKey: Promise<{ readonly pem: string; readonly publicKey: CryptoKey }> | undefined;

/** A throwaway RSA-2048 key pair in PKCS#8 PEM form, cached per test process so tests stay fast. */
export const makeTestFcmKey = Effect.promise(() => {
  if (cachedKey === undefined) {
    cachedKey = (async () => {
      const pair = await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );
      const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
      const lines = base64(der).match(/.{1,64}/g) ?? [];
      const pem = ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join("\n");
      return { pem, publicKey: pair.publicKey };
    })();
  }
  return cachedKey;
});

/** An {@link FcmSetUp} over the synthetic RSA key, with its public key to verify JWT assertions. */
export const makeTestFcmSetUp = (
  overrides: {
    readonly projectId?: string;
    readonly clientEmail?: string;
    readonly bundleId?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const { pem, publicKey } = yield* makeTestFcmKey;
    const setUp = yield* fcmSetUpOf({
      projectId: Option.some(overrides.projectId ?? testFcmProjectId),
      clientEmail: Option.some(overrides.clientEmail ?? testFcmClientEmail),
      privateKey: Option.some(Redacted.make(pem)),
      bundleId: overrides.bundleId === undefined ? Option.none() : Option.some(overrides.bundleId),
    });
    if (setUp === undefined) {
      return yield* Effect.die(new Error("The test credentials should set FCM up."));
    }
    return { setUp: setUp satisfies FcmSetUp, pem, publicKey };
  });

/** A synthetic case-sensitive FCM registration token. */
export const newFcmToken = () => {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `fcmToken_${random.slice(0, 12)}:APA91bMixEdCaSe-${random.slice(12)}`;
};
