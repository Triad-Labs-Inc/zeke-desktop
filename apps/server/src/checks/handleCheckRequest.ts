import { Effect } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type CheckRoom from "./CheckRoom.ts";
import { callSlackApiTest } from "./SlackApiTest.ts";

/**
 * THROWAWAY first-days checks, not product code. Delete this folder once the
 * stack is proven.
 *
 * - `GET /check/room/:name` with `Upgrade: websocket` joins a check room.
 * - `GET /check/slack` calls Slack's `api.test` and returns Slack's answer.
 */

/** The `CheckRoom` namespace the Worker gets by yielding the class. */
export type CheckRooms = Effect.Success<typeof CheckRoom>;

const roomPath = /^\/check\/room\/([A-Za-z0-9_-]{1,64})$/;

export const handleCheckRequest = Effect.fn(function* (
  request: HttpServerRequest,
  pathname: string,
  checkRooms: CheckRooms,
) {
  if (request.method !== "GET") {
    return HttpServerResponse.text("Not found", { status: 404 });
  }

  if (pathname === "/check/slack") {
    return yield* callSlackApiTest.pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
      Effect.catchTag("SlackCallError", (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { ok: false, error: "SlackCallError", cause: String(error.cause) },
            { status: 502 },
          ),
        ),
      ),
    );
  }

  const roomName = roomPath.exec(pathname)?.[1];
  if (roomName !== undefined) {
    if (request.headers["upgrade"]?.toLowerCase() !== "websocket") {
      return HttpServerResponse.text("Expected a WebSocket upgrade", { status: 426 });
    }
    return yield* checkRooms.getByName(roomName).fetch(request);
  }

  return HttpServerResponse.text("Not found", { status: 404 });
});
