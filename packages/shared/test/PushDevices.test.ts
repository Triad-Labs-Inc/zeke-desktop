import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  mobileBundleId,
  mobileBundleIds,
  mobileDevelopmentBundleId,
  RegisterPushDeviceRequest,
} from "../src/index.ts";

const token = "ab".repeat(32);

const device = (bundleId: string) => ({
  platform: "ios",
  token,
  environment: "production",
  bundleId,
});

describe("push devices", () => {
  it("names the App Store build's bundle ID and the development build's beside it", () => {
    assert.strictEqual(mobileBundleId, "so.zeke.mobile");
    assert.strictEqual(mobileDevelopmentBundleId, "so.zeke.mobile.dev");
    assert.deepStrictEqual(mobileBundleIds, ["so.zeke.mobile", "so.zeke.mobile.dev"]);
  });

  it.effect("takes a device of either of the app's bundles and refuses any other", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(RegisterPushDeviceRequest);
      for (const bundleId of mobileBundleIds) {
        assert.strictEqual((yield* decode(device(bundleId))).bundleId, bundleId);
      }
      for (const bundleId of [
        "com.example.other",
        "so.zeke.mobile.dev.other",
        "so.zeke",
        "SO.ZEKE.MOBILE",
        "",
      ]) {
        yield* Effect.flip(decode(device(bundleId)));
      }
    }),
  );
});
