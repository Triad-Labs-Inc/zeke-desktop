import type * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Option } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { desktopSignInPath } from "@zeke/shared";
import { authCheckPage } from "./auth/authCheckPage.ts";
import { desktopSignInPage } from "./auth/signInPage/desktopSignInPage.ts";
import type CheckRoom from "./CheckRoom.ts";
import { type CheckQueueMessage, queueResultKey } from "./CheckStorage.ts";
import { handleDbCheck } from "./db/handleDbCheck.ts";
import type { DevOnlyChecks, SignInSecrets } from "./devOnlyChecks.ts";
import { callSlackApiTest } from "./SlackApiTest.ts";

/**
 * THROWAWAY first-days checks, not product code. Delete this folder once the
 * stack is proven.
 *
 * - `GET /check/room/:name` with `Upgrade: websocket` joins a check room.
 * - `GET /check/slack` calls Slack's `api.test` and returns Slack's answer.
 * - `POST /check/r2` writes an object to the check bucket and reads it back.
 * - `POST /check/queue` sends a message to the check queue.
 * - `GET /check/queue/:id` shows the message once the consumer stored it.
 * - `GET /check/secrets` says which sign-in secrets are bound. It never
 *   returns a value.
 * - `GET` or `POST /check/db` queries the local Postgres (`alchemy dev` only).
 * - `GET /check/auth` is a page for signing in with Google in a browser
 *   (`alchemy dev` only). Better Auth itself answers under `/api/auth/*`.
 * - `GET /check/desktop-sign-in` is the page the desktop app opens in the
 *   system browser to sign in (`alchemy dev` only).
 */

/** The `CheckRoom` namespace the Worker gets by yielding the class. */
export type CheckRooms = Effect.Success<typeof CheckRoom>;

/** Everything the check routes use, bound by the Worker in `Server.ts`. */
export interface CheckBindings {
  readonly rooms: CheckRooms;
  readonly bucket: Cloudflare.R2.ReadWriteBucketClient;
  readonly queue: Cloudflare.Queues.WriteQueueClient;
  readonly secrets: SignInSecrets;
  /** The database checks, present only under `alchemy dev`. */
  readonly devOnly: DevOnlyChecks | undefined;
}

const roomPath = /^\/check\/room\/([A-Za-z0-9_-]{1,64})$/;
const queueResultPath = /^\/check\/queue\/([0-9a-f-]{36})$/;

const notFound = () => HttpServerResponse.text("Not found", { status: 404 });

const noDatabase = () =>
  HttpServerResponse.jsonUnsafe(
    { ok: false, error: "NoDatabase", reason: "No database on this stage yet." },
    { status: 503 },
  );

/** Turn a failed binding call into a 502 that names the failing check. */
const failedCheck = (check: string, errorName: string) => (error: { readonly message: string }) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      { ok: false, check, error: errorName, message: error.message },
      { status: 502 },
    ),
  );

export const handleCheckRequest = Effect.fn(function* (
  request: HttpServerRequest,
  pathname: string,
  bindings: CheckBindings,
) {
  if (pathname === "/check/db") {
    return bindings.devOnly === undefined
      ? noDatabase()
      : yield* handleDbCheck(request, bindings.devOnly.db);
  }
  if (request.method === "POST" && pathname === "/check/r2") {
    return yield* checkR2(bindings.bucket);
  }
  if (request.method === "POST" && pathname === "/check/queue") {
    return yield* sendQueueMessage(bindings.queue);
  }
  if (request.method !== "GET") {
    return notFound();
  }

  if (pathname === "/check/slack") {
    return yield* callSlackApiTest.pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
      Effect.catchTag("SlackApiTestError", (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { ok: false, error: "SlackApiTestError", step: error.step, cause: String(error.cause) },
            { status: 502 },
          ),
        ),
      ),
    );
  }

  if (pathname === "/check/auth") {
    return bindings.devOnly === undefined ? noDatabase() : HttpServerResponse.html(authCheckPage);
  }

  if (pathname === desktopSignInPath) {
    return bindings.devOnly === undefined
      ? noDatabase()
      : HttpServerResponse.html(desktopSignInPage);
  }

  if (pathname === "/check/secrets") {
    const { secrets } = bindings;
    return HttpServerResponse.jsonUnsafe({
      ok: true,
      bound: {
        BETTER_AUTH_SECRET: Option.isSome(secrets.BETTER_AUTH_SECRET),
        GOOGLE_CLIENT_ID: Option.isSome(secrets.GOOGLE_CLIENT_ID),
        GOOGLE_CLIENT_SECRET: Option.isSome(secrets.GOOGLE_CLIENT_SECRET),
      },
    });
  }

  const queueMessageId = queueResultPath.exec(pathname)?.[1];
  if (queueMessageId !== undefined) {
    return yield* readQueueResult(bindings.bucket, queueMessageId);
  }

  const roomName = roomPath.exec(pathname)?.[1];
  if (roomName !== undefined) {
    if (request.headers["upgrade"]?.toLowerCase() !== "websocket") {
      return HttpServerResponse.text("Expected a WebSocket upgrade", { status: 426 });
    }
    return yield* bindings.rooms.getByName(roomName).fetch(request);
  }

  return notFound();
});

/** Write a fresh object, read it back, and report whether the two match. */
const checkR2 = Effect.fn(function* (bucket: Cloudflare.R2.ReadWriteBucketClient) {
  const key = `r2-check/${crypto.randomUUID()}`;
  const written = `first-days check at ${new Date().toISOString()}`;
  return yield* Effect.gen(function* () {
    yield* bucket.put(key, written);
    const object = yield* bucket.get(key);
    const read = object === null ? null : yield* object.text();
    return HttpServerResponse.jsonUnsafe({ ok: read === written, key, written, read });
  }).pipe(Effect.catchTag("R2Error", failedCheck("r2", "R2Error")));
});

/** Send one message; the consumer in `Server.ts` stores it in the bucket. */
const sendQueueMessage = Effect.fn(function* (queue: Cloudflare.Queues.WriteQueueClient) {
  const message: CheckQueueMessage = {
    id: crypto.randomUUID(),
    note: "first-days queue check",
    sentAt: Date.now(),
  };
  return yield* queue.send(message).pipe(
    Effect.map(() =>
      HttpServerResponse.jsonUnsafe(
        { ok: true, sent: message, resultPath: `/check/queue/${message.id}` },
        { status: 202 },
      ),
    ),
    Effect.catchTag("SendError", failedCheck("queue", "SendError")),
  );
});

/** Show the stored message, or 404 while the consumer has not run yet. */
const readQueueResult = Effect.fn(function* (
  bucket: Cloudflare.R2.ReadWriteBucketClient,
  id: string,
) {
  return yield* Effect.gen(function* () {
    const object = yield* bucket.get(queueResultKey(id));
    if (object === null) {
      return HttpServerResponse.jsonUnsafe({ ok: false, received: false }, { status: 404 });
    }
    const stored = yield* object.text();
    return HttpServerResponse.text(stored, { headers: { "content-type": "application/json" } });
  }).pipe(Effect.catchTag("R2Error", failedCheck("queue", "R2Error")));
});
