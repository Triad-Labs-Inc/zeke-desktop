import * as Cloudflare from "@alchemy.run/cloudflare";
import { ALCHEMY_DEV } from "alchemy";
import { Config, Effect, Layer, Stream } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import CheckRoom from "./checks/CheckRoom.ts";
import {
  CheckBucket,
  CheckQueue,
  type CheckQueueMessage,
  queueResultKey,
} from "./checks/CheckStorage.ts";
import { handleAuthRequest, isAuthPath } from "./checks/auth/handleAuthRequest.ts";
import { makeDevOnlyChecks } from "./checks/devOnlyChecks.ts";
import { handleCheckRequest } from "./checks/handleCheckRequest.ts";
import { handleRequest } from "./handleRequest.ts";

/**
 * The Cloudflare Worker. The Stack in `alchemy.run.ts` deploys it; Alchemy
 * bundles this file (`main`) as the Worker's entry point.
 */
export default class Server extends Cloudflare.Worker<Server>()(
  "Server",
  {
    main: import.meta.url,
    // A fixed local address, because Google sign-in needs an exact redirect
    // URL. `strictPort` fails `alchemy dev` when 1337 is taken, in place of
    // quietly moving to the next free port.
    dev: { port: 1337, strictPort: true },
    // First-days check: the bundled script of the desktop sign-in page
    // (`checks/auth/signInPage/`). Build it first with
    // `pnpm --filter @zeke/server build`. The path is relative to the
    // repository root, where `alchemy` runs. A request that matches a file
    // here is answered with the file and never reaches `fetch` below.
    assets: "apps/server/out/sign-in-page",
  },
  Effect.gen(function* () {
    // Throwaway first-days checks: the CheckRoom Durable Object, an R2
    // bucket, a Queue with a consumer, the sign-in secret bindings, and,
    // under `alchemy dev` only, the local database and Better Auth.
    const checkRooms = yield* CheckRoom;
    const checkBucket = yield* Cloudflare.R2.ReadWriteBucket(CheckBucket);
    const checkQueueResource = yield* CheckQueue;
    const checkQueue = yield* Cloudflare.Queues.WriteQueue(checkQueueResource);

    // The consumer stores each message in the bucket, so `/check/queue/:id`
    // can show that a sent message came back through the queue.
    yield* Cloudflare.Queues.consumeQueueMessages<CheckQueueMessage>(
      checkQueueResource,
      (messages) =>
        Stream.runForEach(messages, (message) =>
          checkBucket
            .put(queueResultKey(message.body.id), JSON.stringify(message.body))
            .pipe(Effect.asVoid),
        ),
    );

    // Reading a Config here binds it to the Worker as a secret, for Better
    // Auth and Google sign-in. The values come from Infisical, under
    // `alchemy dev` too (see alchemy.run.ts). Each one is optional: when it
    // is missing, nothing is bound and `/check/secrets` reports it as
    // unbound.
    const secrets = {
      BETTER_AUTH_SECRET: yield* Config.option(Config.Redacted("BETTER_AUTH_SECRET")),
      GOOGLE_CLIENT_ID: yield* Config.option(Config.Redacted("GOOGLE_CLIENT_ID")),
      GOOGLE_CLIENT_SECRET: yield* Config.option(Config.Redacted("GOOGLE_CLIENT_SECRET")),
    };

    // First-days check: deployed stages have no database yet, so the
    // Hyperdrive binding, `/check/db` and Better Auth exist only under
    // `alchemy dev`. `ALCHEMY_DEV` is a Config too: `alchemy dev` sets it,
    // which binds it to the local Worker, so the Worker makes the same choice
    // when it starts. Under `alchemy plan` and `alchemy deploy` it is unset,
    // nothing is bound, and it reads as false.
    const devOnly = (yield* ALCHEMY_DEV) ? yield* makeDevOnlyChecks(secrets) : undefined;

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const { pathname } = new URL(request.originalUrl);
        if (isAuthPath(pathname)) {
          return yield* handleAuthRequest(devOnly);
        }
        if (pathname.startsWith("/check/")) {
          return yield* handleCheckRequest(request, pathname, {
            rooms: checkRooms,
            bucket: checkBucket,
            queue: checkQueue,
            secrets,
            devOnly,
          });
        }
        return yield* handleRequest;
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.R2.ReadWriteBucketBinding,
        Cloudflare.Queues.WriteQueueBinding,
        Cloudflare.Queues.EventSourceLive,
        Cloudflare.Hyperdrive.ConnectBinding,
      ),
    ),
  ),
) {}
