import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Notifications from "expo-notifications";
import { Linking, Platform } from "react-native";
import type { PushPermission } from "../lib/pushNotifications.ts";
import { isRecord } from "../lib/wire.ts";
import { noPushPlatform, type PushPlatform, type PushTap } from "../state/pushController.ts";

/**
 * iOS's notifications through `expo-notifications`, for the push
 * controller: the permission, the raw APNs device token (the server sends
 * through APNs itself, never through Expo's push service), the badge, the
 * banner of a push that arrives while the app is open, and taps.
 *
 * A push's custom data (where a tap goes) is beside `aps` in the APNs
 * payload: `expo-notifications` hands it over as the content's `data`, and
 * as the push trigger's `payload`.
 */

const permissionOf = (status: Notifications.NotificationPermissionsStatus): PushPermission => {
  const ios = status.ios?.status;
  if (
    ios === Notifications.IosAuthorizationStatus.AUTHORIZED ||
    ios === Notifications.IosAuthorizationStatus.PROVISIONAL ||
    ios === Notifications.IosAuthorizationStatus.EPHEMERAL
  ) {
    return "granted";
  }
  if (ios === Notifications.IosAuthorizationStatus.DENIED) {
    return "denied";
  }
  if (ios === Notifications.IosAuthorizationStatus.NOT_DETERMINED) {
    return "undetermined";
  }
  return status.granted ? "granted" : status.canAskAgain ? "undetermined" : "denied";
};

/** The push's custom data: the content's `data`, or the trigger's raw APNs payload. */
const dataOf = (notification: Notifications.Notification): unknown => {
  const { content } = notification.request;
  if (content.data !== undefined && Object.keys(content.data).length > 0) {
    return content.data;
  }
  const trigger: unknown = notification.request.trigger;
  if (isRecord(trigger) && trigger["type"] === "push" && isRecord(trigger["payload"])) {
    return trigger["payload"];
  }
  return undefined;
};

const tapOf = (response: Notifications.NotificationResponse): PushTap => ({
  id: response.notification.request.identifier,
  data: dataOf(response.notification),
});

/**
 * Whether this run is a development one: Expo Go or a development client,
 * whose tokens are APNs sandbox tokens. A store or TestFlight build is
 * `standalone` (or `bare`) and not a development bundle.
 */
const isDevRuntime = __DEV__ || Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

const expoPushPlatform: PushPlatform = {
  available: true,
  isDevRuntime,
  permission: async () => permissionOf(await Notifications.getPermissionsAsync()),
  requestPermission: async () =>
    permissionOf(
      await Notifications.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      }),
    ),
  readToken: async () => {
    const token = await Notifications.getDevicePushTokenAsync();
    if (token.type !== "ios" || typeof token.data !== "string") {
      throw new Error("iOS gave no APNs device token.");
    }
    return token.data;
  },
  setBadge: async (count) => {
    await Notifications.setBadgeCountAsync(count);
  },
  setPresenter: (decide) => {
    Notifications.setNotificationHandler({
      handleNotification: (notification) => {
        // The channel or thread on screen already shows the message: no banner, sound or list entry.
        const show = decide(dataOf(notification));
        return Promise.resolve({
          shouldShowBanner: show,
          shouldShowList: show,
          shouldPlaySound: show,
          shouldSetBadge: false,
        });
      },
    });
  },
  subscribeTaps: (onTap) => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      onTap(tapOf(response));
    });
    return () => subscription.remove();
  },
  lastTap: async () => {
    const response = await Notifications.getLastNotificationResponseAsync();
    return response === null ? null : tapOf(response);
  },
  openSettings: () => Linking.openSettings(),
};

/** This phone's notifications; any platform but iOS gets none. */
export const pushPlatform: PushPlatform = Platform.OS === "ios" ? expoPushPlatform : noPushPlatform;
