import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext, type RuntimeContext, Stage } from "alchemy";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import { Effect, Option, type Redacted } from "effect";
import {
  type ConnectionProps,
  connectionStringFromBinding,
  connectWith,
} from "./DatabaseHyperdrive.ts";

/**
 * Which kind of database a Worker has. One decision, made while Alchemy
 * plans the Stack, for the three ways the Worker runs:
 *
 * - `local`: the Worker that `alchemy dev` runs on this machine, on the
 *   Postgres in `docker-compose.yml`.
 * - `production`: the Worker of the `prod` stage, on PlanetScale Postgres
 *   (`productionDatabase.ts`).
 * - `none`: any other deployed stage, such as a preview. It has no
 *   database, no sign-in secrets and no public origin: `/health` reports
 *   `database: "none"` and every sign-in route answers 503.
 */
export type DatabaseKind = "local" | "production" | "none";

/** The kind of a database the Worker connects to: every {@link DatabaseKind} but `none`. */
export type ConnectedDatabaseKind = Exclude<DatabaseKind, "none">;

/** The stage that gets the production database and the public address. */
export const productionStage = "prod";

/**
 * Where the `prod` Worker handles requests: the Cloudflare data centre
 * closest to this cloud region, the region of the production database
 * (`productionDatabaseRegion` in `productionDatabase.ts`: PlanetScale's
 * `us-east` is AWS us-east-1). A request makes several database calls in a
 * row, so it should pay the distance to the caller once, not once per call.
 * Change the two together. It lives here, not in `productionDatabase.ts`,
 * because the Worker's own code must never import that file (see
 * `connectServerDatabase`).
 */
export const productionWorkerPlacement: Cloudflare.WorkerPlacement = {
  region: "aws:us-east-1",
};

/**
 * The decision itself, from whether the run is `alchemy dev` and its stage.
 * A Worker running on this machine always uses the local database, whatever
 * the stage, so `alchemy dev` never reaches PlanetScale or needs its
 * credentials. `alchemy.run.ts` also picks the Infisical environment with it.
 */
export const chooseDatabaseKind = (run: {
  readonly dev: boolean;
  readonly stage: string;
}): DatabaseKind => {
  if (run.dev) {
    return "local";
  }
  return run.stage === productionStage ? "production" : "none";
};

/**
 * The decision while Alchemy plans the Stack. `dev` is the flag Alchemy's
 * `ProviderMode.defaultProviderMode` reads, which is also what makes the
 * Hyperdrive binding use its `dev` origin.
 */
export const planDatabaseKind = Effect.gen(function* () {
  const context = yield* Effect.serviceOption(AlchemyContext);
  return chooseDatabaseKind({
    dev: Option.exists(context, (alchemyContext) => alchemyContext.dev),
    stage: yield* Stage,
  });
});

/**
 * The name of the plain-text binding that carries the kind from the plan to
 * the running Worker. Neither phase reads it as a `Config`: Config values
 * also come from the shell and the Stack's secret store, and a stray value
 * there must never give a Worker a database the plan did not give it.
 */
export const databaseKindBindingName = "ZEKE_SERVER_DATABASE";

/** What the plan binds to a Worker with a database of `kind`. */
export const databaseKindEnvironment = (kind: ConnectedDatabaseKind) => ({
  [databaseKindBindingName]: kind,
});

/**
 * The kind as the running Worker finds it in its environment. No binding
 * means `none`: the plan binds nothing for a stage without a database. Any
 * other value is `None`, which only a bug in this file could cause.
 */
export const databaseKindFromEnvironment = (
  environment: Readonly<Record<string, unknown>>,
): Option.Option<DatabaseKind> => {
  const value = environment[databaseKindBindingName];
  if (value === undefined) {
    return Option.some("none");
  }
  if (value === "local" || value === "production") {
    return Option.some(value);
  }
  return Option.none();
};

/**
 * The name of the plain-text binding that holds the newest migration the
 * production database had when the Worker was deployed. Nothing reads it:
 * it only orders the deploy, see `connectServerDatabase`.
 */
const deployedAfterMigrationBindingName = "ZEKE_DEPLOYED_AFTER_MIGRATION";

/**
 * The Worker's database kind, in either phase, without declaring or
 * binding anything: the plan's kind while planning, the binding inside
 * the running Worker (dying on a value only a bug in this file could
 * bind). {@link connectServerDatabase} and {@link hasServerDatabase} both
 * read it, so they never disagree.
 */
const serverDatabaseKind = Effect.gen(function* () {
  // oxlint-disable-next-line no-underscore-dangle -- the name is Alchemy's
  if (globalThis.__ALCHEMY_RUNTIME__) {
    const kind = databaseKindFromEnvironment(yield* WorkerEnvironment);
    if (Option.isNone(kind)) {
      return yield* Effect.die(`${databaseKindBindingName} holds an unknown database kind.`);
    }
    return kind.value;
  }
  return yield* planDatabaseKind;
});

/**
 * Whether this Worker has a database, for what is decided by the same
 * kind outside the Worker's own setup, such as a doc room's projection
 * queue (`docs/docProjectionQueue.ts`).
 */
export const hasServerDatabase = Effect.map(serverDatabaseKind, (kind) => kind !== "none");

/**
 * A database the Worker connects to: its kind, and its connection string as
 * an effect to run per request (`makeDatabase` in `@zeke/db` says why).
 */
export interface ConnectedServerDatabase {
  readonly kind: ConnectedDatabaseKind;
  readonly connectionString: Effect.Effect<Redacted.Redacted, never, RuntimeContext>;
}

/** The Worker's database: none, or one it connects to. */
export type ServerDatabase = { readonly kind: "none" } | ConnectedServerDatabase;

const noDatabase: ServerDatabase = { kind: "none" };

/**
 * The Worker's database, in either phase of its setup, which runs once while
 * Alchemy plans the Stack and again inside the running Worker.
 *
 * While planning, it decides with {@link planDatabaseKind}, binds the kind
 * to the Worker and declares the Hyperdrive connection. Inside the running
 * Worker, it reads both bindings back, so both phases always agree.
 */
export const connectServerDatabase = Effect.gen(function* () {
  // Alchemy's bundler sets this flag to true in the Worker it builds, and
  // drops everything after this branch: the planning code, with the
  // `import()` of `productionDatabase.ts` in it, so PlanetScale's code never
  // reaches the Worker's bundle (the same pattern as Alchemy's own Worker
  // bindings). Keep that `import()` below this branch, and import the file
  // from nowhere else in the Worker.
  // oxlint-disable-next-line no-underscore-dangle -- the name is Alchemy's
  if (globalThis.__ALCHEMY_RUNTIME__) {
    const kind = yield* serverDatabaseKind;
    if (kind === "none") {
      return noDatabase;
    }
    return { kind, connectionString: yield* connectionStringFromBinding };
  }

  const kind = yield* serverDatabaseKind;
  if (kind === "none") {
    return noDatabase;
  }
  const server = yield* Cloudflare.Worker;
  yield* server.bind`${databaseKindBindingName}`({ env: databaseKindEnvironment(kind) });
  let connection: ConnectionProps;
  if (kind === "production") {
    const { declareProductionDatabase } = yield* Effect.promise(
      () => import("./productionDatabase.ts"),
    );
    const production = yield* declareProductionDatabase;
    // This binding makes the Worker wait for the database's migrations.
    // Alchemy deploys a resource as soon as its direct inputs are ready, and
    // an input that did not change is ready at once (`waitForDeps` and the
    // `noop` path in `alchemy/src/Apply.ts`). The Worker's other path to the
    // database goes through the Hyperdrive connection and the role, which a
    // new migration leaves unchanged, so without this binding a new Worker
    // version could go live while its migration still runs, or after it
    // failed. With it, a failed migration fails the deploy before the Worker
    // changes. The Worker that was live before keeps running on the migrated
    // schema meanwhile, and a rollback brings older code back over it: that
    // is why every migration must work with the Worker before it.
    yield* server.bind`${deployedAfterMigrationBindingName}`({
      env: { [deployedAfterMigrationBindingName]: production.newestMigration },
    });
    connection = production.connection;
  } else {
    const { localConnection } = yield* Effect.promise(() => import("./localDatabaseConnection.ts"));
    connection = localConnection;
  }
  return { kind, connectionString: yield* connectWith(connection) };
});
