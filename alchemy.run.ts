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
    // Alchemy profile (`alchemy profile edit --add Infisical`). Only the
    // local Worker under `alchemy dev` binds secrets today: the three
    // sign-in secrets, read in `apps/server/src/Server.ts`. A deployed stage
    // has no database and binds none.
    secrets: ({ stage }) => [
      Infisical.Secrets({
        project: "zeke-desktop",
        environment: stage === "prod" ? "prod" : "dev",
      }),
    ],
  },
  Effect.gen(function* () {
    const server = yield* Server;
    return {
      serverUrl: server.url.as<string>(),
    };
  }),
);
