import { assert, describe, it } from "@effect/vitest";
import { mobileBundleId } from "@zeke/shared";
import { ConfigProvider, Effect, Exit, Option, Schema } from "effect";
import {
  AndroidAssetLinks,
  androidAppLinkFingerprintsConfigName,
  androidAppLinkFingerprintsOf,
  androidAssetLinksPath,
  readAndroidAssetLinks,
} from "../src/androidAssetLinks.ts";
import { fakeSignedInAuth, makeTestFetch } from "./testBetterAuth.ts";

const fingerprintA =
  "14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5";
const fingerprintB =
  "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99";

const readWith = (env: Record<string, string>) =>
  readAndroidAssetLinks.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env, preserveEmptyStrings: true }),
    ),
  );

const AssetLinksFile = Schema.Array(
  Schema.Struct({
    relation: Schema.Array(Schema.String),
    target: Schema.Struct({
      namespace: Schema.String,
      package_name: Schema.String,
      sha256_cert_fingerprints: Schema.Array(Schema.String),
    }),
  }),
);

describe("ANDROID_APP_LINK_SHA256_FINGERPRINTS", () => {
  it.effect("leaves the file off when unset or blank", () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* readWith({})));
      assert.isTrue(Option.isNone(yield* readWith({ [androidAppLinkFingerprintsConfigName]: "" })));
      assert.isTrue(
        Option.isNone(yield* readWith({ [androidAppLinkFingerprintsConfigName]: "   " })),
      );
    }),
  );

  it.effect("reads comma-separated fingerprints, trimmed, uppercased and deduplicated", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* readWith({
          [androidAppLinkFingerprintsConfigName]: ` ${fingerprintA} , ${fingerprintB}, ${fingerprintB.toUpperCase()} `,
        }),
        Option.some([fingerprintA, fingerprintB.toUpperCase()]),
      );
      assert.deepStrictEqual(
        yield* androidAppLinkFingerprintsOf(Option.some(`\n${fingerprintB}\n`)),
        Option.some([fingerprintB.toUpperCase()]),
      );
    }),
  );

  it.effect("stops the start for malformed fingerprints without logging the value", () =>
    Effect.gen(function* () {
      for (const value of [
        "not-a-fingerprint",
        fingerprintA.slice(0, -3),
        `${fingerprintA}:AA`,
        fingerprintA.replaceAll(":", ""),
        `${fingerprintA},`,
        `,${fingerprintA}`,
        `${fingerprintA}, ,${fingerprintB}`,
        `ZZ${fingerprintA.slice(2)}`,
      ]) {
        const exit = yield* Effect.exit(
          readWith({ [androidAppLinkFingerprintsConfigName]: value }),
        );
        assert.isTrue(Exit.isFailure(exit), value);
        assert.notInclude(String(exit), value);
      }
    }),
  );
});

describe("GET /.well-known/assetlinks.json", () => {
  it.effect("is the plain 404 on a server without Android fingerprints", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(fakeSignedInAuth);
      const response = yield* fetch(androidAssetLinksPath);
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("serves the Digital Asset Links JSON for the mobile package", () =>
    Effect.gen(function* () {
      const fingerprints = [fingerprintA, fingerprintB.toUpperCase()];
      const fetch = makeTestFetch(fakeSignedInAuth, {
        androidAssetLinks: AndroidAssetLinks.of(Option.some(fingerprints)),
      });
      const response = yield* fetch(androidAssetLinksPath);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("content-type"), "application/json; charset=utf-8");
      assert.strictEqual(response.headers.get("cache-control"), "public, max-age=3600");
      assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
      const body = yield* Schema.decodeEffect(Schema.fromJsonString(AssetLinksFile))(
        yield* Effect.promise(() => response.text()),
      );
      assert.deepStrictEqual(body, [
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: mobileBundleId,
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ]);

      const post = yield* fetch(androidAssetLinksPath, { method: "POST" });
      assert.strictEqual(post.status, 404);
    }),
  );
});
