import { mobileBundleId, mobileBundleIds } from "@zeke/shared/desktopSignIn";
import { pushBundleIdMaxLength } from "@zeke/shared/PushDevices";
import { Config, Effect, Option, Redacted } from "effect";

/**
 * Apple Push Notification service (APNs) credentials, from Infisical
 * (`alchemy.run.ts`), optional like the Slack app's (`slack/slackSetUp.ts`):
 *
 * - `APNS_KEY_P8`: secret, the `.p8` signing key Apple gives (PKCS#8 PEM
 *   of an ES256 key). Its line breaks may be real or written as `\n`.
 * - `APNS_KEY_ID`: the key's 10-character ID.
 * - `APNS_TEAM_ID`: the Apple developer team's 10-character ID.
 * - `APNS_BUNDLE_ID`: optional, the app's bundle ID. Unset, or set to
 *   `mobileBundleId`, pushes go to the App Store build's and the
 *   development build's devices (`mobileBundleIds`), each to its own
 *   bundle's `apns-topic`; one key signs for every app of the team. Any
 *   other value (a fork's own app) is the only topic sent to.
 *
 * With none of the three set, mobile pushes are off (a self-hosted stage,
 * or development): devices still register, and the push consumer acks
 * its jobs. Some but not all set, or one malformed, refuses to start, with
 * a sentence that never holds a value.
 */

export const apnsKeyConfigName = "APNS_KEY_P8";
export const apnsKeyIdConfigName = "APNS_KEY_ID";
export const apnsTeamIdConfigName = "APNS_TEAM_ID";
export const apnsBundleIdConfigName = "APNS_BUNDLE_ID";

/** What Apple's key IDs and team IDs look like. */
const appleIdPattern = /^[A-Z0-9]{10}$/;

/** A reverse-DNS bundle ID, as Xcode allows them. */
const bundleIdPattern = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Web Crypto's key, named the same way in the Worker's types and Node's. */
type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface ApnsSetUp {
  /** The signing key, imported once and never extractable. */
  readonly privateKey: SigningKey;
  readonly keyId: string;
  readonly teamId: string;
  /**
   * The bundle IDs pushes may go to, each the `apns-topic` of the devices
   * registered for it; devices of any other bundle are skipped.
   */
  readonly bundleIds: ReadonlyArray<string>;
  /**
   * A SHA-256 digest of the key and its IDs, in hex: the signed token's
   * cache key (`apnsClient.ts`), so a new key or ID never reuses one
   * signed with the old. Never logged.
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

/** Builds {@link ApnsSetUp} from raw config, or `undefined` when none of the credentials is set. */
export const apnsSetUpOf = (input: {
  readonly key: Option.Option<Redacted.Redacted>;
  readonly keyId: Option.Option<string>;
  readonly teamId: Option.Option<string>;
  readonly bundleId: Option.Option<string>;
}): Effect.Effect<ApnsSetUp | undefined> =>
  Effect.gen(function* () {
    const key = Option.map(input.key, (redacted) => Redacted.value(redacted));
    const blanks = [isBlank(key), isBlank(input.keyId), isBlank(input.teamId)];
    if (blanks.every(Boolean)) {
      return undefined;
    }
    if (blanks.some(Boolean)) {
      return yield* startRefused(
        `Mobile pushes need ${apnsKeyConfigName}, ${apnsKeyIdConfigName} and ${apnsTeamIdConfigName} together: set all three, or none.`,
      );
    }
    const keyId = Option.getOrElse(input.keyId, () => "").trim();
    const teamId = Option.getOrElse(input.teamId, () => "").trim();
    if (!appleIdPattern.test(keyId)) {
      return yield* startRefused(
        `${apnsKeyIdConfigName} must be Apple's 10-character key ID (uppercase letters and digits).`,
      );
    }
    if (!appleIdPattern.test(teamId)) {
      return yield* startRefused(
        `${apnsTeamIdConfigName} must be Apple's 10-character team ID (uppercase letters and digits).`,
      );
    }
    const bundleId = isBlank(input.bundleId)
      ? mobileBundleId
      : Option.getOrElse(input.bundleId, () => "").trim();
    if (bundleId.length > pushBundleIdMaxLength || !bundleIdPattern.test(bundleId)) {
      return yield* startRefused(
        `${apnsBundleIdConfigName} must be a reverse-DNS bundle ID, like the app's own.`,
      );
    }
    const bundleIds: ReadonlyArray<string> =
      bundleId === mobileBundleId ? [...mobileBundleIds] : [bundleId];
    const pem = Option.getOrElse(key, () => "");
    const der = pkcs8Bytes(pem);
    const refusedKey = `${apnsKeyConfigName} must be an Apple .p8 signing key (PKCS#8 PEM of an ES256 key).`;
    if (der === undefined) {
      return yield* startRefused(refusedKey);
    }
    const privateKey = yield* Effect.tryPromise(() =>
      crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
      ]),
    ).pipe(Effect.catch(() => startRefused(refusedKey)));
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${keyId}\n${teamId}\n${bundleIds.join(",")}\n${hex(der.buffer)}`),
      ),
    );
    return { privateKey, keyId, teamId, bundleIds, fingerprint: hex(digest) };
  });

/** Reads the optional APNs credentials from Config / Infisical. */
export const readApnsSetUp = Effect.gen(function* () {
  const key = yield* Config.option(Config.Redacted(apnsKeyConfigName));
  const keyId = yield* Config.option(Config.String(apnsKeyIdConfigName));
  const teamId = yield* Config.option(Config.String(apnsTeamIdConfigName));
  const bundleId = yield* Config.option(Config.String(apnsBundleIdConfigName));
  return yield* apnsSetUpOf({ key, keyId, teamId, bundleId });
});
