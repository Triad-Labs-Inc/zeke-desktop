import {
  activePauseOf,
  defaultNotificationSettings,
  type NotificationSettingsValues,
  notifyAboutLabels,
} from "@zeke/shared/notifySettings";
import type { NotificationSettings, SaveNotificationSettingsRequest } from "./wire.ts";

/**
 * The account's notification settings as the You tab shows and saves
 * them. Pure functions, so the rules run in Vitest.
 */

/**
 * Which of the later fields a save carries: one the server sent, or one
 * the person changed. A server from before `notifyReactions` and
 * `pausedUntil` sends neither, and a save that leaves one out keeps what
 * is stored (`NotificationSettings.ts`), so an untouched default is never
 * written over a value the server keeps.
 */
export interface LaterFields {
  readonly notifyReactions: boolean;
  readonly pausedUntil: boolean;
}

/** The settings with every field, defaults for the ones an older server leaves out. */
export const settingsValuesOf = (settings: NotificationSettings): NotificationSettingsValues => ({
  notifyAbout: settings.notifyAbout,
  showMessage: settings.showMessage,
  playSound: settings.playSound,
  notifyReactions: settings.notifyReactions ?? defaultNotificationSettings.notifyReactions,
  pausedUntil: settings.pausedUntil ?? null,
});

/** Which later fields the server sent. */
export const laterFieldsOf = (settings: NotificationSettings): LaterFields => ({
  notifyReactions: settings.notifyReactions !== undefined,
  pausedUntil: settings.pausedUntil !== undefined,
});

/** The body of a save: every field, and each later one only when `later` says so. */
export const saveRequestOf = (
  values: NotificationSettingsValues,
  later: LaterFields,
): SaveNotificationSettingsRequest => ({
  notifyAbout: values.notifyAbout,
  showMessage: values.showMessage,
  playSound: values.playSound,
  ...(later.notifyReactions ? { notifyReactions: values.notifyReactions } : {}),
  ...(later.pausedUntil ? { pausedUntil: values.pausedUntil } : {}),
});

const twoDigits = (value: number) => String(value).padStart(2, "0");

/** "9:00 AM", in the phone's own time zone. */
const clockLabel = (at: number): string => {
  const date = new Date(at);
  const hours = date.getHours();
  const twelve = hours % 12 === 0 ? 12 : hours % 12;
  return `${twelve}:${twoDigits(date.getMinutes())} ${hours < 12 ? "AM" : "PM"}`;
};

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

const dayStart = (at: number) => {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/** When a pause ends: "9:00 AM" today, "tomorrow at 9:00 AM", or "Mar 4 at 9:00 AM". */
export const pauseEndLabel = (pausedUntil: string, now: number): string => {
  const end = Date.parse(pausedUntil);
  const days = Math.round((dayStart(end) - dayStart(now)) / 86_400_000);
  if (days <= 0) {
    return clockLabel(end);
  }
  if (days === 1) {
    return `tomorrow at ${clockLabel(end)}`;
  }
  const date = new Date(end);
  return `${monthNames[date.getMonth()] ?? ""} ${date.getDate()} at ${clockLabel(end)}`;
};

/** The You tab's one line: a pause first, else what the person is notified about. */
export const notificationSummary = (
  settings: NotificationSettingsValues | null,
  now: number,
): string => {
  if (settings === null) {
    return "Notifications";
  }
  const pause = activePauseOf(settings.pausedUntil, now);
  return pause === null
    ? notifyAboutLabels[settings.notifyAbout]
    : `Paused until ${pauseEndLabel(pause, now)}`;
};
