import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Infisical from "@alchemy.run/infisical";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";
import CheckDb from "./apps/server/src/checks/db/CheckDb.ts";
import Server from "./apps/server/src/Server.ts";

/**
 * Every cloud resource Zeke Desktop runs on. `alchemy deploy` creates them
 * in the Cloudflare and PlanetScale accounts of the person running it.
 */
export default Alchemy.Stack(
  "ZekeDesktop",
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      // PlanetScale's layer brings its own HttpClient, and the Stack gives
      // every provider one, so building the layers side by side is safe.
      // This is the composition Alchemy's examples use.
      // @effect-diagnostics-next-line layerMergeAllWithDependencies:off
      Planetscale.providers(),
      Drizzle.providers(),
    ),
    state: Cloudflare.state(),
    // Secrets come from Infisical project `zeke-desktop`: environment `prod`
    // for the `prod` stage, `dev` for every other stage. `alchemy dev` skips
    // Infisical so local dev needs no Infisical login; the Worker treats the
    // secrets as optional (see Server.ts).
    secrets: ({ stage, alchemyContext }) =>
      alchemyContext.dev
        ? []
        : [
            Infisical.Secrets({
              project: "zeke-desktop",
              environment: stage === "prod" ? "prod" : "dev",
            }),
          ],
  },
  Effect.gen(function* () {
    const { dev } = yield* Alchemy.AlchemyContext;
    const server = yield* Server;

    // First-days check: PlanetScale has no local emulation, so under
    // `alchemy dev` its database, branch and role would be created for real
    // and paid for. Local dev therefore runs without the database check.
    if (dev) {
      return { serverUrl: server.url.as<string>() };
    }

    const checkDb = yield* CheckDb;
    return {
      serverUrl: server.url.as<string>(),
      checkDbUrl: checkDb.url.as<string>(),
    };
  }),
);
