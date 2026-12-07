import type {
  NotificationSettingsAccountView,
  NotificationSettingsViewEncoded,
  SaveNotificationSettingsRequest,
} from "@zeke/shared";
import type { Account } from "./useAccounts.ts";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

/**
 * Each signed-in account's notification settings, as the main process
 * keeps them: loaded from the server, saved there whole, and followed
 * from the account's other computers. The window only shows them and asks
 * for a save; each account carries its own notice.
 */

const getSettings = () => window.zeke.getNotificationSettings();
const onSettingsChanged = (listener: (view: NotificationSettingsViewEncoded) => void) =>
  window.zeke.onNotificationSettingsChanged(listener);

/** The view has no notice of its own: each account carries one. */
export type NotificationSettingsController = MainProcessView<NotificationSettingsViewEncoded>;

/** The latest notification settings; `view` is `undefined` until the main process first answers. */
export function useNotificationSettings(): NotificationSettingsController {
  return useMainProcessView("notification settings", getSettings, onSettingsChanged);
}

/** `accountId`'s settings, if the main process knows the account. */
export function settingsOf(
  controller: NotificationSettingsController,
  accountId: string,
): NotificationSettingsAccountView | undefined {
  return controller.view?.accounts.find((account) => account.accountId === accountId);
}

/** The failure notice to show outside Settings › Notifications for `account`, if any. */
export function notificationNoticeOf(
  controller: NotificationSettingsController,
  account: Account | undefined,
): string | null {
  return (
    controller.notice ??
    (account === undefined || account.status === "signed-out"
      ? null
      : (settingsOf(controller, account.id)?.notice ?? null))
  );
}

/** The settings as a save takes them whole, to change one field of. */
export function settingsInputOf(
  settings: NotificationSettingsAccountView,
): SaveNotificationSettingsRequest {
  return {
    notifyAbout: settings.notifyAbout,
    showMessage: settings.showMessage,
    playSound: settings.playSound,
    notifyReactions: settings.notifyReactions,
    pausedUntil: settings.pausedUntil,
  };
}

/** Saves `settings` whole for `accountId`. */
export function saveSettings(
  controller: NotificationSettingsController,
  accountId: string,
  settings: SaveNotificationSettingsRequest,
) {
  return controller.act(() => window.zeke.saveNotificationSettings(accountId, settings));
}

/**
 * Saves `settings` whole with `change` applied. Resolves once the save is
 * done, so a Button that returns it stays pending until then.
 */
export function saveSettingsChange(
  controller: NotificationSettingsController,
  settings: NotificationSettingsAccountView,
  change: Partial<SaveNotificationSettingsRequest>,
) {
  return saveSettings(controller, settings.accountId, { ...settingsInputOf(settings), ...change });
}

/** Try again: loads `accountId`'s settings again, after a load that failed. */
export function reloadSettings(controller: NotificationSettingsController, accountId: string) {
  return controller.act(() => window.zeke.reloadNotificationSettings(accountId));
}
