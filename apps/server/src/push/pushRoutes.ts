import {
  InvalidWorkspaceRequest,
  mobileBundleIds,
  normalizedPushToken,
  PushDeviceRegistered,
  pushDevicesPath,
  PushDeviceUnregistered,
  RegisterPushDeviceRequest,
  UnregisterPushDeviceRequest,
} from "@zeke/shared";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../Auth.ts";
import { answerFailures, decodeJsonBody, privateResponse } from "../jsonRoutes.ts";
import { PushDevices } from "../PushDevices.ts";

/**
 * The mobile app's push device routes, keyed by the session's person alone
 * (a `userId` in the body is ignored), like the account routes:
 *
 * - `POST /api/push/devices` with `RegisterPushDeviceRequest`
 *   (`content-type: application/json`): registers the phone's APNs token
 *   for the person, answered `PushDeviceRegistered`.
 * - `DELETE /api/push/devices` with `UnregisterPushDeviceRequest`:
 *   removes it if it is the person's, answered `PushDeviceUnregistered`
 *   either way, so the answer never tells whose a token is.
 *
 * Sign-in comes first (401, or 503 when it cannot be checked), then the
 * body: anything but one of the app's own bundle IDs, an APNs token's shape, iOS
 * and a known environment is 400 `InvalidWorkspaceRequest`. A token is
 * stored in lowercase and never logged.
 */

// The routes' one tag for a refused body: see `accountRoutes.ts`.
const invalidDeviceRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "platform": "ios", "token": "<APNs device token, hex>", "environment": "production" | "sandbox", "bundleId": ${mobileBundleIds.map((id) => `"${id}"`).join(" | ")} }.`,
});

const encodeRegistered = HttpServerResponse.schemaJson(PushDeviceRegistered);
const encodeUnregistered = HttpServerResponse.schemaJson(PushDeviceUnregistered);

/** `POST /api/push/devices`. */
const registerDevice = Effect.gen(function* () {
  const session = yield* (yield* Auth).currentSession;
  const body = yield* decodeJsonBody(RegisterPushDeviceRequest, invalidDeviceRequest);
  yield* (yield* PushDevices).register(session.user.id, {
    sessionId: session.sessionId,
    platform: body.platform,
    token: normalizedPushToken(body.token),
    environment: body.environment,
    bundleId: body.bundleId,
  });
  return yield* encodeRegistered({ _tag: "PushDeviceRegistered" }, privateResponse);
});

/** `DELETE /api/push/devices`. */
const unregisterDevice = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(UnregisterPushDeviceRequest, invalidDeviceRequest);
  yield* (yield* PushDevices).unregister(user.id, {
    platform: body.platform,
    token: normalizedPushToken(body.token),
    environment: body.environment,
  });
  return yield* encodeUnregistered({ _tag: "PushDeviceUnregistered" }, privateResponse);
});

/** Whether a request path is the push device route. */
export const isPushDevicesPath = (pathname: string) => pathname === pushDevicesPath;

/** The route for `method`, with its failures answered, or `undefined` (404). */
export const routePushDevices = (method: string) => {
  if (method === "POST") return answerFailures(registerDevice);
  if (method === "DELETE") return answerFailures(unregisterDevice);
  return undefined;
};
