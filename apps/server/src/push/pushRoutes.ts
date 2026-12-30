import {
  AppBadge,
  appBadgePath,
  InvalidWorkspaceRequest,
  mobileBundleIds,
  normalizedPushToken,
  PushDeviceRegistered,
  pushDevicesPath,
  PushDeviceUnregistered,
  RegisterPushDeviceRequest,
  UnregisterPushDeviceRequest,
} from "@zeke/shared/Server";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../Auth.ts";
import { answerFailures, decodeJsonBody, privateResponse } from "../jsonRoutes.ts";
import { PushDevices } from "../PushDevices.ts";
import { requestedDocKinds } from "../signedInRequests.ts";

/**
 * The mobile app's push routes, keyed by the session's person alone
 * (a `userId` in the body is ignored), like the account routes:
 *
 * - `POST /api/push/devices` with `RegisterPushDeviceRequest`
 *   (`content-type: application/json`): registers the phone's APNs or FCM
 *   token for the person, answered `PushDeviceRegistered`. The app names
 *   the document kinds it can open (`?kinds=`, prose docs only when it
 *   names none): a push about a doc of another kind never goes to it.
 * - `DELETE /api/push/devices` with `UnregisterPushDeviceRequest`:
 *   removes it if it is the person's, answered `PushDeviceUnregistered`
 *   either way, so the answer never tells whose a token is.
 *
 * - `GET /api/push/badge`: answers `AppBadge`, the person's app badge now
 *   (`listBadgeCounts`), which the phone shows while the app is open.
 *
 * Sign-in comes first (401, or 503 when it cannot be checked), then the
 * body: anything but one of the app's own bundle IDs, a valid iOS (APNs) or
 * Android (FCM) token shape, and a known environment is 400
 * `InvalidWorkspaceRequest`. APNs tokens are stored in lowercase; FCM tokens
 * keep their exact case. Tokens are never logged.
 */

// The routes' one tag for a refused body: see `accountRoutes.ts`.
const invalidDeviceRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "platform": "ios" | "android", "token": "<APNs hex or FCM registration token>", "environment": "production" | "sandbox", "bundleId": ${mobileBundleIds.map((id) => `"${id}"`).join(" | ")} }.`,
});

const encodeRegistered = HttpServerResponse.schemaJson(PushDeviceRegistered);
const encodeUnregistered = HttpServerResponse.schemaJson(PushDeviceUnregistered);

/** `POST /api/push/devices`. */
const registerDevice = Effect.gen(function* () {
  const session = yield* (yield* Auth).currentSession;
  const docKinds = yield* requestedDocKinds;
  const body = yield* decodeJsonBody(RegisterPushDeviceRequest, invalidDeviceRequest);
  yield* (yield* PushDevices).register(session.user.id, {
    docKinds,
    sessionId: session.sessionId,
    platform: body.platform,
    token: normalizedPushToken(body.platform, body.token),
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
    token: normalizedPushToken(body.platform, body.token),
    environment: body.environment,
  });
  return yield* encodeUnregistered({ _tag: "PushDeviceUnregistered" }, privateResponse);
});

const encodeBadge = HttpServerResponse.schemaJson(AppBadge);

/** `GET /api/push/badge`. */
const getBadge = Effect.gen(function* () {
  const session = yield* (yield* Auth).currentSession;
  const count = yield* (yield* PushDevices).badgeCount({
    userId: session.user.id,
    sessionId: session.sessionId,
  });
  return yield* encodeBadge({ _tag: "AppBadge", count }, privateResponse);
});

/** Whether a request path is one of the push routes. */
export const isPushDevicesPath = (pathname: string) =>
  pathname === pushDevicesPath || pathname === appBadgePath;

/** The route for `method` on the push path `pathname`, with its failures answered, or `undefined` (404). */
export const routePushDevices = (method: string, pathname: string) => {
  if (pathname === appBadgePath) {
    return method === "GET" ? answerFailures(getBadge) : undefined;
  }
  if (method === "POST") return answerFailures(registerDevice);
  if (method === "DELETE") return answerFailures(unregisterDevice);
  return undefined;
};
