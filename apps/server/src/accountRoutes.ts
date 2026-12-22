import {
  AccountDeleted,
  AnalyticsPreference,
  analyticsPreferencePath,
  deleteAccountPath,
  InvalidWorkspaceRequest,
  maxKeptUploads,
  NotificationSettings as NotificationSettingsAnswer,
  notificationSettingsPath,
  RemoveUnsentUploadsRequest,
  SaveAnalyticsPreferenceRequest,
  SaveNotificationSettingsRequest,
  UnsentUploadsRemoved,
  unsentUploadsRemovePath,
} from "@zeke/shared";
import type { NotificationSettingsValues } from "@zeke/shared/notifySettings";
import { DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Account } from "./Account.ts";
import { AnalyticsPreferences } from "./AnalyticsPreferences.ts";
import { Auth } from "./Auth.ts";
import { FileStore } from "./FileStore.ts";
import { removeUnsentInBackground } from "./files/fileRemoval.ts";
import {
  answerFailures,
  decodeJsonBody,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { MessageFiles } from "./MessageFiles.ts";
import { NotificationSettings } from "./NotificationSettings.ts";
import { Rooms } from "./Rooms.ts";
import { Slack } from "./Slack.ts";
import { tellDocsDeleted } from "./tellDocRooms.ts";
import { tellNotificationSettingsChanged, tellWorkspaceDeleted } from "./tellRooms.ts";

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
 *   and `pausedUntil` may be left out, by an app from before them: the
 *   value stored stays. `pausedUntil` is an ISO 8601 time in UTC, or
 *   `null` to end a pause; any other text is 400.
 * - `POST /api/me/unsent-uploads/remove` with `RemoveUnsentUploadsRequest`
 *   (`content-type: application/json`): removes the person's own uploads
 *   not sent that the calling app's installation (`installationId`)
 *   started, in every workspace, except the ids in `keep` (the ones that
 *   app's queued messages and drafts still need), and answers
 *   `UnsentUploadsRemoved`. Keyed by the session's person alone, like the
 *   settings: it names no workspace, touches no one else's upload, no
 *   upload of the person's other installations and no sent file, and
 *   answers counts only. The installation id is never logged. The bytes
 *   go in the background.
 * - `GET /api/me/analytics-preference` answers `AnalyticsPreference`, on
 *   when they never chose; `PUT` with `SaveAnalyticsPreferenceRequest`
 *   (`content-type: application/json`) saves it and answers what was
 *   saved. Off, the server records no product analytics about them
 *   (`analytics/postHogAnalytics.ts`).
 *
 * Only these exact paths; any other method on one is 404, like any route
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
    'Send JSON like { "notifyAbout": "all" | "direct-and-mentions" | "nothing", "showMessage": true, "playSound": true, "notifyReactions": true, "pausedUntil": null | "2026-01-01T09:00:00.000Z" }.',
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

/**
 * How many unsent uploads one call removes at most. An app has at most
 * `maxOpenUploads` (20) open, so one call removes them all; past this the
 * answer's `remaining` says to call again.
 */
const unsentRemovedPerCall = 100;

const invalidKeepRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "installationId": "<uuid>", "keep": ["<file id>", …] }, with at most ${maxKeptUploads} ids.`,
});

const encodeUnsentRemoved = HttpServerResponse.schemaJson(UnsentUploadsRemoved);

/** `POST /api/me/unsent-uploads/remove`. */
const removeUnsentUploads = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(RemoveUnsentUploadsRequest, invalidKeepRequest);
  const { removed, remaining } = yield* (yield* MessageFiles).startRemovingUnsentOf(user.id, {
    installationId: body.installationId,
    keep: body.keep,
    limit: unsentRemovedPerCall,
  });
  yield* removeUnsentInBackground(removed);
  return yield* encodeUnsentRemoved(
    { _tag: "UnsentUploadsRemoved", removed: removed.length, remaining },
    privateResponse,
  );
});

const invalidAnalyticsPreference = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "enabled": false }.',
});

const encodeAnalyticsPreference = HttpServerResponse.schemaJson(AnalyticsPreference);

const answerAnalyticsPreference = (enabled: boolean) =>
  encodeAnalyticsPreference({ _tag: "AnalyticsPreference", enabled }, privateResponse);

/** `GET /api/me/analytics-preference`. */
const getAnalyticsPreference = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  return yield* answerAnalyticsPreference(yield* (yield* AnalyticsPreferences).find(user.id));
});

/** `PUT /api/me/analytics-preference`. */
const saveAnalyticsPreference = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const { enabled } = yield* decodeJsonBody(
    SaveAnalyticsPreferenceRequest,
    invalidAnalyticsPreference,
  );
  yield* (yield* AnalyticsPreferences).save(user.id, enabled);
  return yield* answerAnalyticsPreference(enabled);
});

const encodeAccountDeleted = HttpServerResponse.schemaJson(AccountDeleted);

/** `DELETE /api/me/account`. */
const deleteAccount = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  yield* requireJsonContentType;
  const deleted = yield* (yield* Account).deleteAccount(user.id);
  yield* (yield* Slack).revokeQueuedSoon(deleted.slackTokens);
  yield* tellDocsDeleted(deleted.deletedDocIds);
  const rooms = yield* Rooms;
  const fileStore = yield* FileStore;
  if (deleted.deletedIconKeys.length > 0) {
    yield* rooms.inBackground(
      fileStore.remove(deleted.deletedIconKeys).pipe(Effect.catchCause(() => Effect.void)),
    );
  }
  for (const workspaceId of deleted.deletedWorkspaceIds) {
    yield* tellWorkspaceDeleted(workspaceId, [user.id]);
  }
  for (const { workspaceId } of deleted.departedWorkspaces) {
    yield* rooms.inBackground(
      rooms
        .tell(workspaceId, { kind: "AccessEnded", userIds: [user.id] })
        .pipe(Effect.catchCause(() => Effect.void)),
    );
  }
  return yield* encodeAccountDeleted(
    { _tag: "AccountDeleted", deletedAt: DateTime.fromDateUnsafe(deleted.deletedAt) },
    privateResponse,
  );
});

const accountPaths: ReadonlySet<string> = new Set([
  notificationSettingsPath,
  unsentUploadsRemovePath,
  analyticsPreferencePath,
  deleteAccountPath,
]);

/** Whether a request path is one of the account routes. */
export const isAccountPath = (pathname: string) => accountPaths.has(pathname);

/**
 * The route for `method` on the account path `pathname`, with its failures
 * answered, or `undefined`.
 */
export const routeAccount = (method: string, pathname: string) => {
  if (pathname === deleteAccountPath) {
    return method === "DELETE" ? answerFailures(deleteAccount) : undefined;
  }
  if (pathname === unsentUploadsRemovePath) {
    return method === "POST" ? answerFailures(removeUnsentUploads) : undefined;
  }
  if (pathname === analyticsPreferencePath) {
    if (method === "GET") return answerFailures(getAnalyticsPreference);
    if (method === "PUT") return answerFailures(saveAnalyticsPreference);
    return undefined;
  }
  if (method === "GET") return answerFailures(getSettings);
  if (method === "PUT") return answerFailures(saveSettings);
  return undefined;
};
