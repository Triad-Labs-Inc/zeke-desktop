import * as Notifications from "expo-notifications";
import { Linking } from "react-native";
import type { PushPermission } from "../lib/pushNotifications.ts";
import type { PushPlatform } from "../state/pushController.ts";

/**
 * The push controller's adapter over `expo-notifications`: calls through
 * and nothing more; every rule is in `state/pushController.ts`. The token
 * is the native APNs device token (`getDevicePushTokenAsync`): the server
 * sends through APNs itself, never through Expo's push service.
 */

/** iOS's grants short of a full one that still deliver notifications. */
const quietGrants: ReadonlySet<unknown> = new Set([
  Notifications.IosAuthorizationStatus.PROVISIONAL,
  Notifications.IosAuthorizationStatus.EPHEMERAL,
]);

/** iOS's answer as the app reads it; a provisional or ephemeral grant still delivers. */
const permissionOf = (status: Notifications.NotificationPermissionsStatus): PushPermission => {
  if (status.granted || quietGrants.has(status.ios?.status)) {
    return "granted";
  }
  // iOS asks once: after a refusal it cannot ask again, only Settings can change it.
  return status.canAskAgain ? "undetermined" : "denied";
};

export const expoPushPlatform: PushPlatform = {
  isDevRuntime: __DEV__,
  getPermission: async () => permissionOf(await Notifications.getPermissionsAsync()),
  requestPermission: async () =>
    permissionOf(
      await Notifications.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      }),
    ),
  getDeviceToken: async () => {
    const token: { readonly data: unknown } = await Notifications.getDevicePushTokenAsync();
    return token.data;
  },
  onTokenChange: (listener) => {
    const subscription = Notifications.addPushTokenListener((token) => listener(token.data));
    return () => subscription.remove();
  },
  setBadgeCount: async (count) => {
    await Notifications.setBadgeCountAsync(count);
  },
  setForegroundPresenter: (decide) => {
    Notifications.setNotificationHandler({
      handleNotification: (notification) => {
        const show = decide(notification);
        return Promise.resolve({
          shouldShowBanner: show,
          shouldShowList: show,
          shouldPlaySound: show,
          shouldSetBadge: false,
        });
      },
    });
  },
  lastResponse: () => Notifications.getLastNotificationResponseAsync(),
  onResponse: (listener) => {
    const subscription = Notifications.addNotificationResponseReceivedListener(listener);
    return () => subscription.remove();
  },
  openSettings: () => Linking.openSettings(),
};
