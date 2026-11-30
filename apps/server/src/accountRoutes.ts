import {
  InvalidWorkspaceRequest,
  NotificationSettings as NotificationSettingsAnswer,
  notificationSettingsPath,
  SaveNotificationSettingsRequest,
} from "@zeke/shared";
import type { NotificationSettingsValues } from "@zeke/shared/notifySettings";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { answerFailures, decodeJsonBody, privateResponse } from "./jsonRoutes.ts";
import { NotificationSettings } from "./NotificationSettings.ts";
import { tellNotificationSettingsChanged } from "./tellRooms.ts";

/**
 * The routes of the signed-in person's own account, beside `GET /api/me`:
 *
 * - `GET /api/me/notification-settings`: answers `NotificationSettings`,
 *   the defaults when they never saved any.
 * - `PUT /api/me/notification-settings` with the whole settings object
 *   (`SaveNotificationSettingsRequest`, `content-type: application/json`):
 *   saves them for every workspace of the account, answers what is
 *   stored, and the person's own live connections in each of their
 *   workspaces then hear `NotificationSettingsChanged`. `notifyReactions`
 *   may be left out, by an app from before it: the value stored stays.
 *
 * Only this exact path; any other method on it is 404, like any route
 * the server does not have. Sign-in comes first, then the body. Success is
 * 200, and a refusal carries its tagged JSON body (`answerFailures`).
 */

const encodeSettings = HttpServerResponse.schemaJson(NotificationSettingsAnswer);

// The routes' one tag for a refused body, though no workspace is named:
// the desktop app reads a 400 as our refusal only by that tag
// (`refusalStatuses`), and a tag of its own would add a refusal to every
// list that reads them, for no difference in what the app does.
const invalidSettingsRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "notifyAbout": "all" | "direct-and-mentions" | "nothing", "showMessage": true, "playSound": true, "notifyReactions": true }.',
});

const answerSettings = (values: NotificationSettingsValues) =>
  encodeSettings({ _tag: "NotificationSettings", ...values }, privateResponse);

/** `GET /api/me/notification-settings`. */
const getSettings = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  return yield* answerSettings(yield* (yield* NotificationSettings).find(user.id));
});

/** `PUT /api/me/notification-settings`. */
const saveSettings = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(SaveNotificationSettingsRequest, invalidSettingsRequest);
  const saved = yield* (yield* NotificationSettings).save(user.id, body);
  yield* tellNotificationSettingsChanged(user);
  return yield* answerSettings(saved);
});

/** Whether a request path is one of the account routes. */
export const isAccountPath = (pathname: string) => pathname === notificationSettingsPath;

/** The route for `method` on an account path, with its failures answered, or `undefined`. */
export const routeAccount = (method: string) => {
  if (method === "GET") return answerFailures(getSettings);
  if (method === "PUT") return answerFailures(saveSettings);
  return undefined;
};
