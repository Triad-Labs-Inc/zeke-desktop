import {
  activePauseOf,
  type ChannelNotify,
  defaultNotificationSettings,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";
import type { NotificationSettingsSave } from "./apiClient.ts";
import type { PushPermission } from "./pushNotifications.ts";
import type { ServerNotificationSettings } from "./wire.ts";

/**
 * The account's notification settings as Account & Workspace edits them, as pure
 * functions: what the screen shows (the server's settings with the
 * person's edits on top), the whole body a save sends, the words of a
 * pause, and what the push section says.
 */

/** Fields the person changed and the server has not yet answered. */
export type SettingsEdits = Partial<NotificationSettingsValues>;

/** What the screen shows: the server's settings, a missing field as its default, then the edits. */
export const shownSettings = (
  server: ServerNotificationSettings,
  ...edits: ReadonlyArray<SettingsEdits | null>
): NotificationSettingsValues => {
  const { settings } = server;
  let shown: NotificationSettingsValues = {
    notifyAbout: settings.notifyAbout,
    showMessage: settings.showMessage,
    playSound: settings.playSound,
    notifyReactions: settings.notifyReactions ?? defaultNotificationSettings.notifyReactions,
    pausedUntil: settings.pausedUntil ?? null,
  };
  for (const edit of edits) {
    if (edit !== null) {
      shown = { ...shown, ...edit };
    }
  }
  return shown;
};

/** Two edits as one, the later winning. */
export const mergedEdits = (
  earlier: SettingsEdits | null,
  later: SettingsEdits,
): SettingsEdits => ({
  ...earlier,
  ...later,
});

/**
 * The whole body of a save: every field a newer server sent untouched, the
 * three fields every server has, and `notifyReactions` and `pausedUntil`
 * only when the server sent them or the person changed them. An older
 * server reads a missing one as "keep what is stored", so this phone never
 * turns reactions off or ends a pause it never saw.
 */
export const saveRequestOf = (
  server: ServerNotificationSettings,
  edits: SettingsEdits,
): NotificationSettingsSave => {
  const shown = shownSettings(server, edits);
  const sendReactions =
    server.settings.notifyReactions !== undefined || edits.notifyReactions !== undefined;
  const sendPause = server.settings.pausedUntil !== undefined || edits.pausedUntil !== undefined;
  return {
    ...server.extra,
    notifyAbout: shown.notifyAbout,
    showMessage: shown.showMessage,
    playSound: shown.playSound,
    ...(sendReactions ? { notifyReactions: shown.notifyReactions } : {}),
    ...(sendPause ? { pausedUntil: shown.pausedUntil } : {}),
  };
};

const twoDigits = (value: number) => String(value).padStart(2, "0");

/** "9:00 AM", in the phone's own time zone. */
const clockLabel = (at: Date): string => {
  const hours = at.getHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${twoDigits(at.getMinutes())} ${hours < 12 ? "AM" : "PM"}`;
};

const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const monthNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const dayStart = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/**
 * When a pause ends, as the screen says it: "Paused until 9:00 AM",
 * "Paused until tomorrow at 9:00 AM", or with the date further off; `null`
 * when nothing is paused at `nowMs` (none, or one that has ended).
 */
export const pauseLabel = (pausedUntil: string | null, nowMs: number): string | null => {
  const active = activePauseOf(pausedUntil, nowMs);
  if (active === null) {
    return null;
  }
  const end = new Date(Date.parse(active));
  const now = new Date(nowMs);
  const days = Math.round((dayStart(end) - dayStart(now)) / 86_400_000);
  const clock = clockLabel(end);
  if (days <= 0) {
    return `Paused until ${clock}`;
  }
  if (days === 1) {
    return `Paused until tomorrow at ${clock}`;
  }
  const date = `${weekdayNames[end.getDay()] ?? ""}, ${monthNames[end.getMonth()] ?? ""} ${end.getDate()}`;
  return `Paused until ${date} at ${clock}`;
};

/** What the push section asks of the person: allow, open device settings, or try again. */
export type PushStatusAction = "request" | "open-settings" | "retry";

export interface PushStatusView {
  readonly message: string;
  readonly action: { readonly kind: PushStatusAction; readonly label: string } | null;
}

/** The push section's words and its one action, from notification permission and registration. */
export const pushStatusOf = (input: {
  readonly available: boolean;
  readonly permission: PushPermission | null;
  readonly registered: boolean;
  readonly registering: boolean;
}): PushStatusView => {
  if (!input.available) {
    return { message: "Push notifications aren't available on this device.", action: null };
  }
  switch (input.permission) {
    case null:
      return { message: "Checking push notifications…", action: null };
    case "undetermined":
      return {
        message: "Get mentions, direct messages and replies on this phone when Zeke is closed.",
        action: { kind: "request", label: "Turn on" },
      };
    case "denied":
      return {
        message: "Notifications for Zeke are off in device settings.",
        action: { kind: "open-settings", label: "Open Settings" },
      };
    default:
      if (input.registered) {
        return { message: "This phone gets push notifications.", action: null };
      }
      if (input.registering) {
        return { message: "Setting up push notifications…", action: null };
      }
      return {
        message: "This phone isn't set up for push notifications yet.",
        action: { kind: "retry", label: "Try again" },
      };
  }
};

/**
 * A place's own notification setting in a word, as its header's options
 * show it beside Notifications (the sheet itself names each in full).
 */
export const channelNotifyShortLabels: Readonly<Record<ChannelNotify, string>> = {
  usual: "Usual",
  all: "Every message",
  mentions: "Mentions",
  nothing: "Muted",
};
