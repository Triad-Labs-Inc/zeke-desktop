import { Schema } from "effect";
import { ChannelId, channelPath } from "./Channels.ts";
import { currentUserPath } from "./CurrentUser.ts";
import { channelNotifyValues, notifyAboutValues } from "./notifySettings.ts";
import { isUtcInstantText } from "./utcInstants.ts";

/**
 * The notification settings the server keeps: the account's, one for all
 * its workspaces and computers, and each channel's own, per person. The
 * values and their words are in `notifySettings.ts`; what they decide is
 * `notificationRules.ts`, which the desktop app and the server's mobile
 * pushes share.
 */

/** The account's "Notify me about". */
export const NotifyAbout = Schema.Literals(notifyAboutValues);

export type NotifyAbout = typeof NotifyAbout.Type;

/** A channel's own setting; `usual` defers to the account's. */
export const ChannelNotify = Schema.Literals(channelNotifyValues);

export type ChannelNotify = typeof ChannelNotify.Type;

/**
 * When a pause of notifications ends: ISO 8601 in UTC
 * (`isUtcInstantText`). Any other text is refused.
 */
export const PausedUntil = Schema.String.check(
  Schema.makeFilter((value) => isUtcInstantText(value) || "an ISO 8601 time in UTC"),
);

/**
 * `GET` the signed-in person's notification settings (answers
 * {@link NotificationSettings}: the defaults when they never saved any),
 * and `PUT` them whole ({@link SaveNotificationSettingsRequest}, with
 * `content-type: application/json`), answered with what was saved. They
 * belong to the account, not to a workspace. After a `PUT` the person's own
 * live connections hear `NotificationSettingsChanged`, so their other
 * computers read them again.
 */
export const notificationSettingsPath = `${currentUserPath}/notification-settings`;

/**
 * The fields of the account's settings, as the desktop window's view
 * (`DesktopNotificationSettings.ts`) carries them: every one, always.
 */
export const notificationSettingsFields = {
  notifyAbout: NotifyAbout,
  /** Off: a notification says only who wrote and where, never the text. */
  showMessage: Schema.Boolean,
  /** Off: a notification is silent. */
  playSound: Schema.Boolean,
  /** Off: no notification of someone else's reaction to the person's own message. */
  notifyReactions: Schema.Boolean,
  /** Until when notifications are paused, or `null` (`isNotificationsPaused`). */
  pausedUntil: Schema.NullOr(PausedUntil),
};

/**
 * The fields as the server answers and takes them: `notifyReactions` and
 * `pausedUntil` came later, so either may be missing. A server from before
 * one answers none (an app shows the default and leaves it out of its
 * saves until the person changes it: `saveRequestOf`), and an app from
 * before one saves the others alone, which the server reads as "keep what
 * is stored": an older app's save never turns reactions off or ends a
 * pause. An explicit `null` `pausedUntil` ends a pause.
 */
const serverSettingsFields = {
  ...notificationSettingsFields,
  notifyReactions: Schema.optionalKey(Schema.Boolean),
  pausedUntil: Schema.optionalKey(Schema.NullOr(PausedUntil)),
};

/** The account's notification settings, as the server answers them. */
export const NotificationSettings = Schema.TaggedStruct(
  "NotificationSettings",
  serverSettingsFields,
);

export type NotificationSettings = typeof NotificationSettings.Type;

/**
 * The JSON body of `PUT /api/me/notification-settings`: every field, but
 * `notifyReactions` and `pausedUntil` may be left out (an older app),
 * which keeps the value stored. Other fields are ignored.
 */
export const SaveNotificationSettingsRequest = Schema.Struct(serverSettingsFields);

export type SaveNotificationSettingsRequest = typeof SaveNotificationSettingsRequest.Type;

/**
 * `PUT` the person's own setting for one channel or conversation
 * ({@link SetChannelNotifyRequest}), answered with {@link ChannelNotifySaved}.
 * Only someone in the channel has one: someone viewing a public channel
 * they have not joined is refused (403 `WorkspaceActionNotAllowed`). The
 * person's own live connections then hear `ChannelNotifyChanged`.
 */
export const channelNotifyPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/notification-setting`;

/** The JSON body of `PUT …/channels/<channelId>/notification-setting`. Other fields are ignored. */
export const SetChannelNotifyRequest = Schema.Struct({ setting: ChannelNotify });

export type SetChannelNotifyRequest = typeof SetChannelNotifyRequest.Type;

/** The answer to setting a channel's own setting: the setting now stored. */
export const ChannelNotifySaved = Schema.TaggedStruct("ChannelNotifySaved", {
  channelId: ChannelId,
  setting: ChannelNotify,
});

export type ChannelNotifySaved = typeof ChannelNotifySaved.Type;
