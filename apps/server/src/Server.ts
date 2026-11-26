import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import { handleRequest } from "./handleRequest.ts";

/**
 * The Cloudflare Worker. The Stack in `alchemy.run.ts` deploys it; Alchemy
 * bundles this file (`main`) as the Worker's entry point.
 */
export default class Server extends Cloudflare.Worker<Server>()(
  "Server",
  { main: import.meta.url },
  Effect.succeed({ fetch: handleRequest }),
) {}
