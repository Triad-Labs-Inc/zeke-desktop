import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { NotificationSettingsListener } from "./NotificationSettings.ts";
import { encodeNotificationSettingsView } from "./notificationSettingsIpc.ts";

/**
 * The Electron implementation of the notification settings' listener, the
 * only module of `notificationSettings` that reaches Electron, through
 * `sendToAppWindows` in `appWindows.ts`.
 */

/** Sends every new view of the settings to the app's windows. */
export const electronNotificationSettingsListener = (appPageUrl: string) =>
  Layer.succeed(
    NotificationSettingsListener,
    NotificationSettingsListener.of({
      changed: (view) =>
        sendToAppWindows(
          appPageUrl,
          IpcChannel.notificationSettingsChanged,
          encodeNotificationSettingsView(view),
        ),
    }),
  );
