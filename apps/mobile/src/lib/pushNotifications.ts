import { apnsDeviceTokenPattern } from "./apiClient.ts";
import type { ChatTarget } from "./inboxModel.ts";
import { isRecord, isUuid, type PushEnvironment } from "./wire.ts";

/**
 * The rules of the phone's pushes, as pure functions: which token and
 * gateway to register, where a tapped notification goes, and whether one
 * that arrives while the app is open shows. The server sends pushes
 * straight through APNs (`apps/server/src/push`), never through Expo's
 * push service, so the app registers the native device token.
 */

/** What iOS allows: notifications on, off in Settings, or not asked yet. */
export type PushPermission = "granted" | "denied" | "undetermined";

/**
 * The APNs device token as the server stores it (lowercase hex), or
 * `undefined` for anything else, which is never sent.
 */
export const readApnsToken = (data: unknown): string | undefined =>
  typeof data === "string" && apnsDeviceTokenPattern.test(data) ? data.toLowerCase() : undefined;

/**
 * The APNs gateway of this run's token. A debug run from Xcode, even of
 * the production bundle ID on a real iPhone, gets a sandbox token; a
 * TestFlight or App Store build gets a production one.
 */
export const pushEnvironmentOf = (isDevRuntime: boolean): PushEnvironment =>
  isDevRuntime ? "sandbox" : "production";

/** Where a push goes: its workspace, and the message in a channel or thread. */
export interface PushTarget extends ChatTarget {
  readonly workspaceId: string;
  readonly messageId: string;
}

/**
 * The target a push carries beside `aps` (`alertPayload` in the server's
 * `apnsClient.ts`), every id a UUID, or `undefined`. A payload is never
 * trusted further: the session checks the workspace is the account's own.
 */
export const parsePushTarget = (data: unknown): PushTarget | undefined => {
  if (!isRecord(data)) {
    return undefined;
  }
  const { workspaceId, channelId, messageId, parentMessageId } = data;
  if (!isUuid(workspaceId) || !isUuid(channelId) || !isUuid(messageId)) {
    return undefined;
  }
  if (parentMessageId !== undefined && parentMessageId !== null && !isUuid(parentMessageId)) {
    return undefined;
  }
  return {
    workspaceId,
    channelId,
    messageId,
    parentMessageId: parentMessageId ?? null,
  };
};

/** What the app reads of a delivered notification (`Notification` in `expo-notifications`). */
export interface NotificationLike {
  readonly request: {
    readonly identifier: string;
    readonly content: { readonly data?: unknown };
    readonly trigger?: unknown;
  };
}

/** What the app reads of a tap (`NotificationResponse` in `expo-notifications`). */
export interface NotificationResponseLike {
  readonly notification: NotificationLike;
  readonly actionIdentifier: string;
}

/** iOS's action when the person swiped a notification away: nothing to open. */
export const dismissActionIdentifier = "com.apple.UNNotificationDismissActionIdentifier";

/**
 * The target of a notification: from its data, or from the remote
 * payload iOS kept (`trigger.payload`), whichever reads.
 */
export const pushTargetOf = (notification: NotificationLike): PushTarget | undefined => {
  const fromData = parsePushTarget(notification.request.content.data);
  if (fromData !== undefined) {
    return fromData;
  }
  const { trigger } = notification.request;
  return isRecord(trigger) ? parsePushTarget(trigger["payload"]) : undefined;
};

/** The channel or thread the person is looking at. */
export interface PushFocus extends ChatTarget {
  readonly workspaceId: string;
}

/**
 * Whether a notification that arrives while the app is open shows: not
 * when the person is already looking at that very channel or thread.
 */
export const shouldPresent = (target: PushTarget | undefined, focus: PushFocus | null): boolean =>
  target === undefined ||
  focus === null ||
  target.workspaceId !== focus.workspaceId ||
  target.channelId !== focus.channelId ||
  target.parentMessageId !== focus.parentMessageId;
