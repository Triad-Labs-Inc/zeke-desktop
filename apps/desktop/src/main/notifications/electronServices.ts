import { app, Notification } from "electron";
import { Effect, Layer } from "effect";
import { showAppWindows } from "../appWindows.ts";
import { Notifier } from "./Notifications.ts";
import { escapedForMarkup } from "./notificationRules.ts";

/**
 * The Electron implementation of `Notifier`, the only notifications module
 * that imports `electron`: the system's notifications (`Notification`),
 * the Dock's badge on macOS, and the window, through `appWindows.ts`
 * (`showAppWindows`, which also shows a window hidden on close).
 *
 * A system that cannot show notifications (`Notification.isSupported()`),
 * that the person told not to, or that refuses (on macOS only a signed
 * build may show one: the development app's `show()` fails), shows
 * nothing, and the person is told nothing and never asked again. The log
 * says so once per run, in one fixed sentence, so a developer is not left
 * guessing. Nothing here logs what a notification says.
 */

/**
 * The notifications shown and not yet clicked or closed: Electron drops a
 * notification's click once nothing holds it. At most this many are held;
 * an older one still shows, its click then does nothing.
 */
const heldAtMost = 50;

export const electronNotifier = (appPageUrl: string) =>
  Layer.sync(Notifier, () => notifierFor(appPageUrl));

/** The notifier, for the window of the app's page `appPageUrl`. */
function notifierFor(appPageUrl: string) {
  const held = new Set<Notification>();
  // The notifications shown with an id, by it, while held: a new one replaces it.
  const byId = new Map<string, Notification>();
  let refusalLogged = false;
  const release = (notification: Notification) => {
    held.delete(notification);
    for (const [id, shown] of byId) {
      if (shown === notification) {
        byId.delete(id);
      }
    }
  };
  const logRefusalOnce = () => {
    if (!refusalLogged) {
      refusalLogged = true;
      Effect.runFork(
        Effect.logInfo("The system did not show a notification; none is shown this run."),
      );
    }
  };
  return Notifier.of({
    show: (content, { silent, id }, onClick) =>
      Effect.sync(() => {
        try {
          if (!Notification.isSupported()) {
            logRefusalOnce();
            return;
          }
          const notification = new Notification({
            title: content.title,
            subtitle: content.subtitle,
            body: process.platform === "linux" ? escapedForMarkup(content.body) : content.body,
            // The system's default sound, unless the account's "Play a sound" is off.
            silent,
            ...(id === undefined ? {} : { id }),
          });
          // A notification shown with an `id` replaces the one still shown
          // under it (the reactions to one message within a minute): the
          // held one is closed first, which takes it off the screen and out
          // of Notification Center, and the new one carries the same id,
          // which macOS (`UNNotificationRequest`'s identifier) and Windows
          // (the toast's tag) treat as the same notification, so at most
          // one shows. Linux has no ids: closing the held one is all it
          // does there.
          const replaced = id === undefined ? undefined : byId.get(id);
          if (replaced !== undefined) {
            release(replaced);
            replaced.close();
          }
          if (id !== undefined) {
            byId.set(id, notification);
          }
          notification.on("click", () => {
            release(notification);
            Effect.runFork(onClick);
          });
          notification.on("close", () => release(notification));
          notification.on("failed", () => {
            release(notification);
            logRefusalOnce();
          });
          held.add(notification);
          if (held.size > heldAtMost) {
            const oldest = held.values().next().value;
            if (oldest !== undefined) {
              release(oldest);
            }
          }
          notification.show();
        } catch {
          logRefusalOnce();
        }
      }),
    setBadge: (text) =>
      Effect.sync(() => {
        app.dock?.setBadge(text);
      }),
    bringWindowForward: Effect.andThen(
      Effect.sync(() => {
        // macOS: the app comes to the front even when another one is.
        if (process.platform === "darwin") {
          app.focus({ steal: true });
        }
      }),
      showAppWindows(appPageUrl),
    ),
  });
}
