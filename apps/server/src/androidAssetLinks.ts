import { mobileBundleId } from "@zeke/shared/desktopSignIn";
import { Config, Context, Effect, Option } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * The Digital Asset Links file Android reads to open the server's HTTPS links
 * in the mobile app (Android App Links).
 *
 * `ANDROID_APP_LINK_SHA256_FINGERPRINTS` is optional non-secret config from
 * Infisical (`alchemy.run.ts`), read only on a server with a database (other
 * stages use {@link AndroidAssetLinks.none}): comma-separated 32-byte
 * colon-hex SHA-256 signing certificate fingerprints. When unset or blank,
 * the server has no such file and the path is the plain 404. A malformed
 * value stops the start without logging it.
 */

export const androidAssetLinksPath = "/.well-known/assetlinks.json";

export const androidAppLinkFingerprintsConfigName = "ANDROID_APP_LINK_SHA256_FINGERPRINTS";

/** A 32-byte SHA-256 certificate fingerprint: 32 hex pairs separated by colons. */
const sha256FingerprintPattern = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31}$/;

/**
 * The SHA-256 certificate fingerprints whose Android app opens the server's
 * links, or `None` for a server without the file.
 */
export class AndroidAssetLinks extends Context.Service<
  AndroidAssetLinks,
  Option.Option<ReadonlyArray<string>>
>()("@zeke/server/AndroidAssetLinks") {
  static readonly none = AndroidAssetLinks.of(Option.none());
}

/**
 * Parses comma-separated SHA-256 fingerprints, trimmed, uppercased and
 * deduplicated; dies on any malformed entry without logging the value.
 */
export const androidAppLinkFingerprintsOf = (
  value: Option.Option<string>,
): Effect.Effect<Option.Option<ReadonlyArray<string>>> => {
  if (Option.isNone(value) || value.value.trim() === "") {
    return Effect.succeedNone;
  }
  const seen = new Set<string>();
  const fingerprints: Array<string> = [];
  for (const rawPart of value.value.split(",")) {
    const part = rawPart.trim();
    if (!sha256FingerprintPattern.test(part)) {
      // The value is never logged: say only what shape it must have.
      return Effect.die(
        new Error(
          `${androidAppLinkFingerprintsConfigName} must be comma-separated 32-byte SHA-256 fingerprints (hex pairs separated by colons).`,
        ),
      );
    }
    const normalized = part.toUpperCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      fingerprints.push(normalized);
    }
  }
  return Effect.succeedSome(fingerprints);
};

/** Reads optional `ANDROID_APP_LINK_SHA256_FINGERPRINTS` from Config / Infisical. */
export const readAndroidAssetLinks = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String(androidAppLinkFingerprintsConfigName));
  return AndroidAssetLinks.of(yield* androidAppLinkFingerprintsOf(raw));
});

/** The file's JSON for `fingerprints`. */
export const androidAssetLinksOf = (fingerprints: ReadonlyArray<string>) => [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: mobileBundleId,
      sha256_cert_fingerprints: fingerprints,
    },
  },
];

/** `GET /.well-known/assetlinks.json`: the file, or 404 without fingerprints. */
export const androidAssetLinksResponse = Effect.gen(function* () {
  const fingerprints = yield* AndroidAssetLinks;
  if (Option.isNone(fingerprints)) {
    return HttpServerResponse.text("Not found", { status: 404 });
  }
  return HttpServerResponse.text(JSON.stringify(androidAssetLinksOf(fingerprints.value)), {
    contentType: "application/json; charset=utf-8",
    headers: {
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
});
