import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  mobileBundleId,
  mobileBundleIds,
  mobileDevelopmentBundleId,
  normalizedPushToken,
  pushTokenMaxLength,
  RegisterPushDeviceRequest,
  UnregisterPushDeviceRequest,
} from "../src/index.ts";

const apnsToken = "ab".repeat(32);
const fcmToken = "dK9x-Example_Token.1234:APA91bF9zQ7mN2pL8vR4wX6yT0cH3jK5nM8qB";

const iosDevice = (bundleId: string) => ({
  platform: "ios",
  token: apnsToken,
  environment: "production",
  bundleId,
});

const androidDevice = (bundleId: string) => ({
  platform: "android",
  token: fcmToken,
  environment: "production",
  bundleId,
});

describe("push devices", () => {
  it("names the App Store build's bundle ID and the development build's beside it", () => {
    assert.strictEqual(mobileBundleId, "so.zeke.mobile");
    assert.strictEqual(mobileDevelopmentBundleId, "so.zeke.mobile.dev");
    assert.deepStrictEqual(mobileBundleIds, ["so.zeke.mobile", "so.zeke.mobile.dev"]);
  });

  it("lowercases APNs tokens and preserves exact case for FCM tokens", () => {
    assert.strictEqual(normalizedPushToken("ios", "AB".repeat(32)), "ab".repeat(32));
    assert.strictEqual(normalizedPushToken("android", fcmToken), fcmToken);
  });

  it.effect(
    "takes iOS and Android devices of either of the app's bundles and refuses any other",
    () =>
      Effect.gen(function* () {
        const decodeRegister = Schema.decodeUnknownEffect(RegisterPushDeviceRequest);
        const decodeUnregister = Schema.decodeUnknownEffect(UnregisterPushDeviceRequest);
        for (const bundleId of mobileBundleIds) {
          assert.strictEqual((yield* decodeRegister(iosDevice(bundleId))).bundleId, bundleId);
          assert.strictEqual((yield* decodeRegister(androidDevice(bundleId))).bundleId, bundleId);
        }
        assert.strictEqual(
          (yield* decodeUnregister({ platform: "ios", token: apnsToken, environment: "sandbox" }))
            .platform,
          "ios",
        );
        assert.strictEqual(
          (yield* decodeUnregister({
            platform: "android",
            token: fcmToken,
            environment: "production",
          })).platform,
          "android",
        );
        for (const bundleId of [
          "com.example.other",
          "so.zeke.mobile.dev.other",
          "so.zeke",
          "SO.ZEKE.MOBILE",
          "",
        ]) {
          yield* Effect.flip(decodeRegister(iosDevice(bundleId)));
          yield* Effect.flip(decodeRegister(androidDevice(bundleId)));
        }
        // Malformed tokens per platform.
        for (const bad of [
          { ...iosDevice(mobileBundleId), token: fcmToken },
          { ...iosDevice(mobileBundleId), token: "a".repeat(63) },
          { ...iosDevice(mobileBundleId), token: "a".repeat(201) },
          { ...androidDevice(mobileBundleId), token: "short-token" },
          { ...androidDevice(mobileBundleId), token: "a".repeat(31) },
          { ...androidDevice(mobileBundleId), token: "a".repeat(pushTokenMaxLength + 1) },
          { ...androidDevice(mobileBundleId), token: `${fcmToken} space` },
          { ...androidDevice(mobileBundleId), token: `${fcmToken}\n` },
          { ...androidDevice(mobileBundleId), token: `${fcmToken}/slash` },
        ]) {
          yield* Effect.flip(decodeRegister(bad));
          yield* Effect.flip(
            decodeUnregister({
              platform: bad.platform,
              token: bad.token,
              environment: bad.environment,
            }),
          );
        }
      }),
  );
});
