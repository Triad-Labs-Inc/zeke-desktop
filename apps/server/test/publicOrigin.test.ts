import { assert, describe, it } from "@effect/vitest";
import { localServerOrigin, productionServerOrigin } from "@zeke/shared";
import { ConfigProvider, Effect } from "effect";
import { publicOriginProblem, publicUrlConfigName, readPublicOrigin } from "../src/publicOrigin.ts";
import type { ConnectedDatabaseKind } from "../src/serverDatabase.ts";

describe("publicOriginProblem", () => {
  it("accepts an https origin, and http only on this machine", () => {
    for (const origin of [
      "https://zeke-test.trycloudflare.com",
      "https://zeke.example:8443",
      "http://127.0.0.1:1337",
    ]) {
      assert.isUndefined(publicOriginProblem(origin), origin);
    }
  });

  it("refuses anything that is not exactly an origin", () => {
    for (const value of [
      "",
      "zeke.example",
      "http://zeke.example",
      "ftp://zeke.example",
      "https://zeke.example/",
      "https://zeke.example/path",
      "https://zeke.example?x=1",
      "https://zeke.example#x",
      "https://user:secret@zeke.example",
      "https://ZEKE.example",
      " https://zeke.example",
    ]) {
      const problem = publicOriginProblem(value);
      assert.isString(problem, value);
      assert.include(problem ?? "", publicUrlConfigName);
    }
  });
});

// As Alchemy reads the shell: an empty value counts as set.
const readWith = (env: Record<string, string>, kind: ConnectedDatabaseKind = "local") =>
  readPublicOrigin(kind).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env, preserveEmptyStrings: true }),
    ),
  );

describe("readPublicOrigin", () => {
  it.effect("defaults to the local address when the setting is absent", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* readWith({}), localServerOrigin);
    }),
  );

  it.effect("reads a valid origin", () =>
    Effect.gen(function* () {
      const origin = "https://zeke-test.trycloudflare.com";
      assert.strictEqual(yield* readWith({ [publicUrlConfigName]: origin }), origin);
    }),
  );

  it.effect("fails, naming the setting, for a value that is set but not an origin", () =>
    Effect.gen(function* () {
      for (const value of ["https://zeke.example/", "http://zeke.example", ""]) {
        const error = yield* Effect.flip(readWith({ [publicUrlConfigName]: value }));
        assert.include(String(error), publicUrlConfigName, value);
      }
    }),
  );

  it.effect("gives production its fixed address, whatever the setting says", () =>
    Effect.gen(function* () {
      for (const env of [
        {},
        { [publicUrlConfigName]: localServerOrigin },
        { [publicUrlConfigName]: "https://zeke-test.trycloudflare.com" },
        { [publicUrlConfigName]: "not an origin" },
      ]) {
        assert.strictEqual(yield* readWith(env, "production"), productionServerOrigin);
      }
    }),
  );
});
