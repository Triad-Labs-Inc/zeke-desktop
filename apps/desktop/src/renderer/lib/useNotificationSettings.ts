import type {
  NotificationSettingsAccountView,
  NotificationSettingsViewEncoded,
  SaveNotificationSettingsRequest,
} from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

/**
 * Each signed-in account's notification settings, as the main process
 * keeps them: loaded from the server, saved there whole, and followed
 * from the account's other computers. The window only shows them and asks
 * for a save; each account carries its own notice.
 */

/** The view with the `notice` `useMainProcessView` expects; this view has one per account. */
type ViewWithNotice = NotificationSettingsViewEncoded & { readonly notice: null };

const withNoNotice = (view: NotificationSettingsViewEncoded): ViewWithNotice => ({
  ...view,
  notice: null,
});

const getSettings = () => window.zeke.getNotificationSettings().then(withNoNotice);
const onSettingsChanged = (listener: (view: ViewWithNotice) => void) =>
  window.zeke.onNotificationSettingsChanged((view) => listener(withNoNotice(view)));

export type NotificationSettingsController = MainProcessView<ViewWithNotice>;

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

/** Saves `settings` whole for `accountId`. */
export function saveSettings(
  controller: NotificationSettingsController,
  accountId: string,
  settings: SaveNotificationSettingsRequest,
) {
  return controller.act(() =>
    window.zeke.saveNotificationSettings(accountId, settings).then(withNoNotice),
  );
}

/** Try again: loads `accountId`'s settings again, after a load that failed. */
export function reloadSettings(controller: NotificationSettingsController, accountId: string) {
  return controller.act(() => window.zeke.reloadNotificationSettings(accountId).then(withNoNotice));
}
