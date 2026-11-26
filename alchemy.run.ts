import * as Cloudflare from "@alchemy.run/cloudflare";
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
  },
  Effect.gen(function* () {
    const server = yield* Server;
    return {
      serverUrl: server.url.as<string>(),
    };
  }),
);
