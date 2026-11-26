import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import CheckRoom from "./checks/CheckRoom.ts";
import { handleCheckRequest } from "./checks/handleCheckRequest.ts";
import { handleRequest } from "./handleRequest.ts";

/**
 * The Cloudflare Worker. The Stack in `alchemy.run.ts` deploys it; Alchemy
 * bundles this file (`main`) as the Worker's entry point.
 */
export default class Server extends Cloudflare.Worker<Server>()(
  "Server",
  { main: import.meta.url },
  Effect.gen(function* () {
    // Throwaway first-days check: binds the CheckRoom Durable Object.
    const checkRooms = yield* CheckRoom;

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const { pathname } = new URL(request.originalUrl);
        if (pathname.startsWith("/check/")) {
          return yield* handleCheckRequest(request, pathname, checkRooms);
        }
        return yield* handleRequest;
      }),
    };
  }),
) {}
