import { assert, describe, it } from "@effect/vitest";
import { AlchemyContext, Stage } from "alchemy";
import { Effect, Option } from "effect";
import {
  databaseKindBindingName,
  databaseKindEnvironment,
  databaseKindFromEnvironment,
  planDatabaseKind,
  productionStage,
} from "../src/serverDatabase.ts";

// The plan as each CLI command runs it: `alchemy dev` sets `dev: true`,
// `alchemy plan` and `alchemy deploy` leave it false.
const planUnder = (run: { readonly dev: boolean; readonly stage: string }) =>
  planDatabaseKind.pipe(
    Effect.provideService(Stage, run.stage),
    Effect.provideService(AlchemyContext, {
      dotAlchemy: ".alchemy",
      dev: run.dev,
      adopt: false,
    }),
  );

describe("planDatabaseKind", () => {
  it.effect("gives `alchemy dev` the local database on every stage, prod included", () =>
    Effect.gen(function* () {
      for (const stage of [productionStage, "dev_someone", "pr-12"]) {
        assert.strictEqual(yield* planUnder({ dev: true, stage }), "local", stage);
      }
    }),
  );

  it.effect("gives a deploy of the prod stage the production database", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* planUnder({ dev: false, stage: productionStage }), "production");
    }),
  );

  it.effect("gives a deploy of any other stage no database, near misses of prod included", () =>
    Effect.gen(function* () {
      for (const stage of ["pr-12", "live_someone", "production", "Prod"]) {
        assert.strictEqual(yield* planUnder({ dev: false, stage }), "none", stage);
      }
    }),
  );
});

describe("databaseKindFromEnvironment", () => {
  it("reads back exactly the kind the plan binds", () => {
    for (const kind of ["local", "production"] as const) {
      assert.deepStrictEqual(
        databaseKindFromEnvironment(databaseKindEnvironment(kind)),
        Option.some(kind),
      );
    }
  });

  it("reads no binding as no database, which is what the plan binds for none", () => {
    assert.deepStrictEqual(databaseKindFromEnvironment({}), Option.some("none"));
  });

  it("refuses anything else, which only a bug could bind", () => {
    for (const value of ["none", "", "Production", 1, null]) {
      assert.isTrue(
        Option.isNone(databaseKindFromEnvironment({ [databaseKindBindingName]: value })),
        String(value),
      );
    }
  });
});
