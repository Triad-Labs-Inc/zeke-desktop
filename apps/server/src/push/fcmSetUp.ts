import { mobileBundleId, mobileBundleIds } from "@zeke/shared/desktopSignIn";
import { pushBundleIdMaxLength } from "@zeke/shared/PushDevices";
import { Config, Effect, Option, Redacted } from "effect";

/**
 * Firebase Cloud Messaging (FCM HTTP v1) credentials, from Infisical
 * (`alchemy.run.ts`), optional like APNs' (`push/apnsSetUp.ts`):
 *
 * - `FCM_PROJECT_ID`: the Firebase / Google Cloud project ID.
 * - `FCM_CLIENT_EMAIL`: the Firebase service account email.
 * - `FCM_PRIVATE_KEY`: secret, the service account's PKCS#8 RSA private key
 *   PEM. Its line breaks may be real or written as `\n`.
 * - `FCM_BUNDLE_ID`: optional, the app's Android package name. Unset, or set
 *   to `mobileBundleId`, pushes go to both the production and development
 *   builds (`mobileBundleIds`). Any other value (a fork's own app) is the
 *   only package sent to.
 *
 * With none of the three required values set, Android pushes are off:
 * devices still register, and the push consumer skips Android devices.
 * Some but not all set, or one malformed, refuses to start, with a sentence
 * that never holds a value.
 */

export const fcmProjectIdConfigName = "FCM_PROJECT_ID";
export const fcmClientEmailConfigName = "FCM_CLIENT_EMAIL";
export const fcmPrivateKeyConfigName = "FCM_PRIVATE_KEY";
export const fcmBundleIdConfigName = "FCM_BUNDLE_ID";

/** Google Cloud / Firebase project IDs: 6 to 30 lowercase letters, digits, or hyphens. */
const fcmProjectIdPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** A service account email address, with no whitespace or control characters. */
const fcmClientEmailPattern = /^[^\s\p{Cc}@]+@[^\s\p{Cc}@]+\.[^\s\p{Cc}@]+$/u;

const fcmClientEmailMaxLength = 254;

/** A reverse-DNS Android package name. */
const bundleIdPattern = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;

/** Web Crypto's key, named the same way in the Worker's types and Node's. */
type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface FcmSetUp {
  /** The signing key, imported once and never extractable. */
  readonly privateKey: SigningKey;
  readonly projectId: string;
  readonly clientEmail: string;
  /**
   * The package names / bundle IDs pushes may go to; devices of any other
   * bundle are skipped.
   */
  readonly bundleIds: ReadonlyArray<string>;
  /**
   * A SHA-256 digest of the key and its identifiers, in hex: the OAuth2
   * access token's cache key (`fcmClient.ts`), so new credentials never
   * reuse a token minted with the old. Never logged.
   */
  readonly fingerprint: string;
}

const startRefused = (sentence: string) => Effect.die(new Error(sentence));

const isBlank = (value: Option.Option<string>) => Option.isNone(value) || value.value.trim() === "";

/** The DER bytes of a PKCS#8 PEM, with real or escaped line breaks; `undefined` when it is not one. */
const pkcs8Bytes = (pem: string): Uint8Array<ArrayBuffer> | undefined => {
  const text = pem.replaceAll("\\n", "\n").trim();
  const match = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----$/.exec(
    text,
  );
  if (match === null) {
    return undefined;
  }
  try {
    const binary = atob((match[1] ?? "").replace(/\s+/g, ""));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
};

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Builds {@link FcmSetUp} from raw config, or `undefined` when none of the credentials is set. */
export const fcmSetUpOf = (input: {
  readonly projectId: Option.Option<string>;
  readonly clientEmail: Option.Option<string>;
  readonly privateKey: Option.Option<Redacted.Redacted>;
  readonly bundleId: Option.Option<string>;
}): Effect.Effect<FcmSetUp | undefined> =>
  Effect.gen(function* () {
    const key = Option.map(input.privateKey, (redacted) => Redacted.value(redacted));
    const blanks = [isBlank(input.projectId), isBlank(input.clientEmail), isBlank(key)];
    if (blanks.every(Boolean)) {
      return undefined;
    }
    if (blanks.some(Boolean)) {
      return yield* startRefused(
        `Android pushes need ${fcmProjectIdConfigName}, ${fcmClientEmailConfigName} and ${fcmPrivateKeyConfigName} together: set all three, or none.`,
      );
    }
    const projectId = Option.getOrElse(input.projectId, () => "").trim();
    const clientEmail = Option.getOrElse(input.clientEmail, () => "").trim();
    if (!fcmProjectIdPattern.test(projectId)) {
      return yield* startRefused(
        `${fcmProjectIdConfigName} must be a Firebase project ID (6 to 30 lowercase letters, digits, or hyphens).`,
      );
    }
    if (clientEmail.length > fcmClientEmailMaxLength || !fcmClientEmailPattern.test(clientEmail)) {
      return yield* startRefused(
        `${fcmClientEmailConfigName} must be a Firebase service account email address.`,
      );
    }
    const bundleId = isBlank(input.bundleId)
      ? mobileBundleId
      : Option.getOrElse(input.bundleId, () => "").trim();
    if (bundleId.length > pushBundleIdMaxLength || !bundleIdPattern.test(bundleId)) {
      return yield* startRefused(
        `${fcmBundleIdConfigName} must be a reverse-DNS package name, like the app's own.`,
      );
    }
    const bundleIds: ReadonlyArray<string> =
      bundleId === mobileBundleId ? [...mobileBundleIds] : [bundleId];
    const pem = Option.getOrElse(key, () => "");
    const der = pkcs8Bytes(pem);
    const refusedKey = `${fcmPrivateKeyConfigName} must be a Firebase service account private key (PKCS#8 PEM of an RS256 key).`;
    if (der === undefined) {
      return yield* startRefused(refusedKey);
    }
    const privateKey = yield* Effect.tryPromise(() =>
      crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
        "sign",
      ]),
    ).pipe(Effect.catch(() => startRefused(refusedKey)));
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          `${projectId}\n${clientEmail}\n${bundleIds.join(",")}\n${hex(der.buffer)}`,
        ),
      ),
    );
    return { privateKey, projectId, clientEmail, bundleIds, fingerprint: hex(digest) };
  });

/** Reads the optional FCM credentials from Config / Infisical. */
export const readFcmSetUp = Effect.gen(function* () {
  const projectId = yield* Config.option(Config.String(fcmProjectIdConfigName));
  const clientEmail = yield* Config.option(Config.String(fcmClientEmailConfigName));
  const privateKey = yield* Config.option(Config.Redacted(fcmPrivateKeyConfigName));
  const bundleId = yield* Config.option(Config.String(fcmBundleIdConfigName));
  return yield* fcmSetUpOf({ projectId, clientEmail, privateKey, bundleId });
});
