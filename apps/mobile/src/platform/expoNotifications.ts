import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Notifications from "expo-notifications";
import { Linking, Platform } from "react-native";
import type { PushDevicePlatform, PushPermission } from "../lib/pushNotifications.ts";
import { isRecord } from "../lib/wire.ts";
import { noPushPlatform, type PushPlatform, type PushTap } from "../state/pushController.ts";

/**
 * iOS (APNs) and Android (FCM) notifications through `expo-notifications`, for
 * the push controller: permission, raw native push token (the server sends
 * straight to APNs / FCM, never through Expo's push service), Android
 * notification channels, badges, foreground banners, and taps.
 *
 * A push's custom data (where a tap goes) is beside `aps` in APNs payloads and
 * in `message.data` for FCM payloads.
 */

/** Android notification channel IDs matching `apps/server/src/push/fcmClient.ts`. */
export const androidMessagesChannelId = "messages";
export const androidSilentMessagesChannelId = "messages-silent";

let androidChannelsReady: Promise<void> | null = null;

/**
 * Creates Android's notification channels before requesting permission or
 * reading a token (required on Android 8+ and for the Android 13+ permission
 * prompt). Clears the cached promise on error so a later try can retry.
 */
const ensureAndroidChannels = (): Promise<void> => {
  if (Platform.OS !== "android") {
    return Promise.resolve();
  }
  if (androidChannelsReady === null) {
    androidChannelsReady = Promise.all([
      Notifications.setNotificationChannelAsync(androidMessagesChannelId, {
        name: "Messages",
        importance: Notifications.AndroidImportance.HIGH,
        sound: "default",
      }),
      Notifications.setNotificationChannelAsync(androidSilentMessagesChannelId, {
        name: "Silent notifications",
        importance: Notifications.AndroidImportance.DEFAULT,
        sound: null,
      }),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        androidChannelsReady = null;
        throw error;
      });
  }
  return androidChannelsReady;
};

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

/** The push's custom data: the content's `data`, or the trigger's raw APNs / FCM payload. */
const dataOf = (notification: Notifications.Notification): unknown => {
  const { content } = notification.request;
  if (isRecord(content.data) && Object.keys(content.data).length > 0) {
    return content.data;
  }
  const trigger: unknown = notification.request.trigger;
  if (isRecord(trigger) && trigger["type"] === "push") {
    if (isRecord(trigger["payload"])) {
      return trigger["payload"];
    }
    const remoteMessage = trigger["remoteMessage"];
    if (isRecord(remoteMessage) && isRecord(remoteMessage["data"])) {
      return remoteMessage["data"];
    }
  }
  return undefined;
};

const tapOf = (response: Notifications.NotificationResponse): PushTap => ({
  id: response.notification.request.identifier,
  data: dataOf(response.notification),
});

/**
 * Whether this run is a development one: Expo Go or a development client,
 * whose iOS tokens are APNs sandbox tokens. A store / TestFlight / release APK
 * build is `standalone` (or `bare`).
 */
const isDevRuntime = __DEV__ || Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

const makeExpoPushPlatform = (devicePlatform: PushDevicePlatform): PushPlatform => ({
  available: true,
  devicePlatform,
  isDevRuntime,
  permission: async () => {
    if (devicePlatform === "android") {
      await ensureAndroidChannels();
    }
    return permissionOf(await Notifications.getPermissionsAsync());
  },
  requestPermission: async () => {
    if (devicePlatform === "android") {
      await ensureAndroidChannels();
    }
    return permissionOf(
      await Notifications.requestPermissionsAsync(
        devicePlatform === "ios"
          ? { ios: { allowAlert: true, allowBadge: true, allowSound: true } }
          : undefined,
      ),
    );
  },
  readToken: async () => {
    if (devicePlatform === "android") {
      await ensureAndroidChannels();
    }
    const token = await Notifications.getDevicePushTokenAsync();
    if (token.type !== devicePlatform || typeof token.data !== "string") {
      throw new Error(
        devicePlatform === "ios"
          ? "iOS gave no APNs device token."
          : "Android gave no FCM registration token.",
      );
    }
    return token.data;
  },
  setBadge: async (count) => {
    try {
      await Notifications.setBadgeCountAsync(count);
    } catch {
      // Some Android launchers do not support app icon badges.
    }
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
});

/** This phone's notifications on iOS and Android; other platforms get none. */
export const pushPlatform: PushPlatform =
  Platform.OS === "ios"
    ? makeExpoPushPlatform("ios")
    : Platform.OS === "android"
      ? makeExpoPushPlatform("android")
      : noPushPlatform;
