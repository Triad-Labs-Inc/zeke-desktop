import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Server from "./apps/server/src/Server.ts";

/**
 * Every cloud resource Zeke Desktop runs on. `alchemy deploy` creates them
 * in the Cloudflare account of the person running it.
 */
export default Alchemy.Stack(
  "ZekeDesktop",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
    // Secrets come from Infisical project `zeke-desktop`: environment `prod`
    // for the `prod` stage, `dev` for every other stage, `alchemy dev`
    // included. Alchemy logs in with the machine identity stored in the
    // Alchemy profile (`alchemy profile edit --add Infisical`).
    secrets: ({ stage }) => [
      Infisical.Secrets({
        project: "zeke-desktop",
        environment: stage === "prod" ? "prod" : "dev",
      }),
    ],
  },
  Effect.gen(function* () {
    // First-days check: deployed stages have no database yet. The Worker
    // binds the local Postgres through Hyperdrive only under `alchemy dev`
    // (see apps/server/src/checks/devOnlyChecks.ts).
    const server = yield* Server;
    return { serverUrl: server.url.as<string>() };
  }),
);
