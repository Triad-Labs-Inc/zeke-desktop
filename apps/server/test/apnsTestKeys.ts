import { Effect, Option, Redacted } from "effect";
import { type ApnsSetUp, apnsSetUpOf } from "../src/push/apnsSetUp.ts";

/**
 * Throwaway APNs credentials for tests: an EC P-256 key generated afresh
 * for each call, never a real one, with obviously synthetic IDs.
 */

export const testKeyId = "KEYID00001";
export const testTeamId = "TEAMID0001";

const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** A new P-256 key pair, the private key as the PKCS#8 PEM Apple's `.p8` file holds. */
export const makeTestApnsKey = Effect.promise(async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const lines = base64(der).match(/.{1,64}/g) ?? [];
  const pem = ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join("\n");
  return { pem, publicKey: pair.publicKey };
});

/** An {@link ApnsSetUp} over a new test key, with its public key to verify signatures. */
export const makeTestApnsSetUp = (
  overrides: { readonly keyId?: string; readonly bundleId?: string } = {},
) =>
  Effect.gen(function* () {
    const { pem, publicKey } = yield* makeTestApnsKey;
    const setUp = yield* apnsSetUpOf({
      key: Option.some(Redacted.make(pem)),
      keyId: Option.some(overrides.keyId ?? testKeyId),
      teamId: Option.some(testTeamId),
      bundleId: overrides.bundleId === undefined ? Option.none() : Option.some(overrides.bundleId),
    });
    if (setUp === undefined) {
      return yield* Effect.die(new Error("The test credentials should set APNs up."));
    }
    return { setUp: setUp satisfies ApnsSetUp, pem, publicKey };
  });

/** A synthetic APNs device token: 64 random hex characters. */
export const newApnsToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The address a fake `fetch` was called with. */
export const requestUrlOf = (input: string | URL | Request) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** The JSON body a fake `fetch` was sent, unread. */
export const requestJsonOf = (init: RequestInit | undefined): unknown =>
  typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
