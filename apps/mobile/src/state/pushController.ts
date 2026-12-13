import type { ApiClient, PushDevice } from "../lib/apiClient.ts";
import { failureSentence } from "../lib/failureCopy.ts";
import type { AppActivity, SetTimer } from "../lib/liveRoom.ts";
import {
  isPushDeviceToken,
  type PushDevicePlatform,
  type PushFocus,
  type PushPermission,
  pushEnvironmentOf,
  type PushTarget,
  pushTargetOf,
  shouldPresent,
} from "../lib/pushNotifications.ts";
import { type AccountBinding, sameAccountBinding } from "./notificationSettingsController.ts";

/**
 * This phone's pushes, sent by the server straight through APNs: its
 * device token registered for the signed-in account, the banner of a push
 * that arrives while the app is open, the icon's badge, and where a tap
 * goes. Plain TypeScript over a {@link PushPlatform}, so it runs in Vitest.
 *
 * A phone's token belongs to one account at a time, and pushes never
 * follow the wrong one:
 *
 * - Every device write (`POST` and `DELETE`) goes through `serializeWrite`,
 *   one after the other, so a sign-out's `DELETE` never passes the `POST`
 *   before it.
 * - Changing account, or signing out, aborts a `POST` in flight at once.
 *   A `POST` the server still answered `ok` for an account that is no
 *   longer active is undone with a `DELETE` before the next write; only a
 *   `DELETE` that succeeded marks that session clean (`cleanedSessions`),
 *   so a failed one is tried again by `unregister`.
 * - `unregister` waits at most `unregisterTimeoutMs` for its `DELETE`, and
 *   halfway sends it at once if the write queue is still blocked.
 */

export interface PushTap {
  /** The notification's own id, so one tap is handled once. */
  readonly id: string;
  /** The push's custom data: the target the server wrote beside `aps`. */
  readonly data: unknown;
}

/** Phone notifications, through `expo-notifications` (`platform/expoNotifications.ts`). */
export interface PushPlatform {
  /** Whether this device can get pushes at all; `noPushPlatform` cannot. */
  readonly available: boolean;
  /** Which native push platform this device uses (`ios` for APNs, `android` for FCM). */
  readonly devicePlatform: PushDevicePlatform;
  /** A development run (sandbox APNs tokens), not a release build. */
  readonly isDevRuntime: boolean;
  readonly permission: () => Promise<PushPermission>;
  readonly requestPermission: () => Promise<PushPermission>;
  /** The raw APNs hex token or case-sensitive FCM registration token; rejects when unavailable. */
  readonly readToken: () => Promise<string>;
  readonly setBadge: (count: number) => Promise<void>;
  /** Decides, for a push that arrives while the app is open, whether its banner shows. */
  readonly setPresenter: (decide: (data: unknown) => boolean) => void;
  readonly subscribeTaps: (onTap: (tap: PushTap) => void) => () => void;
  /** The tap that opened the app, if one did. */
  readonly lastTap: () => Promise<PushTap | null>;
  readonly openSettings: () => Promise<void>;
}

/** A device without pushes: the simulator of a test, or a phone where they could not load. */
export const noPushPlatform: PushPlatform = {
  available: false,
  devicePlatform: "ios",
  isDevRuntime: false,
  permission: () => Promise.resolve("denied"),
  requestPermission: () => Promise.resolve("denied"),
  readToken: () => Promise.reject(new Error("No pushes on this device.")),
  setBadge: () => Promise.resolve(),
  setPresenter: () => undefined,
  subscribeTaps: () => () => undefined,
  lastTap: () => Promise.resolve(null),
  openSettings: () => Promise.resolve(),
};

/** The longest a sign-out waits for this phone's `DELETE`. */
export const unregisterTimeoutMs = 3000;

export interface PushServices {
  readonly api: ApiClient;
  /** This build's bundle ID (`AppConfig.bundleId`). */
  readonly bundleId: string;
  readonly platform: PushPlatform;
  readonly setTimer: SetTimer;
  readonly appActivity: AppActivity;
  readonly onSessionEnded: (accountId: string) => void;
  /** A tap on a push this app can read: the session checks it is the active account's. */
  readonly onTap: (target: PushTarget) => void;
  /** A push arrived while the app is open: the badge is read again. */
  readonly onPushArrived: () => void;
  /** Keeps "Not now" on the push prompt, on this phone. */
  readonly rememberPromptDismissed: () => void;
}

export interface PushSnapshot {
  readonly available: boolean;
  /** The OS's answer, or `null` before it was asked. */
  readonly permission: PushPermission | null;
  /** This phone's token is registered for the active account. */
  readonly registered: boolean;
  readonly registering: boolean;
  readonly promptDismissed: boolean;
  readonly problem: string | null;
}

const pushSetUpProblem = "Zeke couldn't set up push notifications on this phone.";

export const createPushController = (services: PushServices) => {
  const { api, platform } = services;
  let snapshot: PushSnapshot = {
    available: platform.available,
    permission: null,
    registered: false,
    registering: false,
    promptDismissed: false,
    problem: null,
  };
  let account: AccountBinding | null = null;
  /** Grows with every account change and every `unregister`: older work stops. */
  let generation = 0;
  let deviceToken: string | null = null;
  let registeredFor: { readonly accountId: string; readonly token: string } | null = null;
  let postAbort: AbortController | null = null;
  let deviceWrite: Promise<void> = Promise.resolve();
  /** Sessions whose `DELETE` succeeded: their `unregister` need not send another. */
  const cleanedSessions = new Set<string>();
  let focusClaims: ReadonlyArray<{ readonly id: number; readonly focus: PushFocus }> = [];
  let nextClaim = 0;
  const handledTaps = new Set<string>();
  let stopTaps: (() => void) | null = null;
  let stopActivity: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<PushSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? account : null);

  const environment = pushEnvironmentOf(platform.isDevRuntime);

  /** Runs device writes one at a time, in the order they were asked for. */
  const serializeWrite = (write: () => Promise<void>): Promise<void> => {
    const run = deviceWrite.then(write).catch(() => undefined);
    deviceWrite = run;
    return run;
  };

  const readToken = async (): Promise<string | null> => {
    try {
      const token = await platform.readToken();
      if (!isPushDeviceToken(platform.devicePlatform, token)) {
        return null;
      }
      deviceToken = token;
      return token;
    } catch {
      return null;
    }
  };

  const abortPost = () => {
    postAbort?.abort();
    postAbort = null;
  };

  const register = async (): Promise<void> => {
    const started = generation;
    const active = account;
    if (active === null || !platform.available) {
      return;
    }
    const permission = await platform.permission().catch(() => null);
    if (current(started) === null) {
      return;
    }
    if (permission === null) {
      update({ problem: pushSetUpProblem });
      return;
    }
    if (permission !== snapshot.permission) {
      update({ permission });
    }
    if (permission !== "granted") {
      return;
    }
    if (registeredFor?.accountId === active.accountId && registeredFor.token === active.token) {
      return;
    }
    update({ registering: true });
    const token = deviceToken ?? (await readToken());
    if (current(started) === null) {
      return;
    }
    if (token === null) {
      update({ registering: false, problem: pushSetUpProblem });
      return;
    }
    const device: PushDevice = {
      platform: platform.devicePlatform,
      token,
      environment,
      bundleId: services.bundleId,
    };
    await serializeWrite(async () => {
      if (current(started) === null) {
        // Superseded before its turn: never sent.
        return;
      }
      const controller = new AbortController();
      postAbort = controller;
      const response = await api.registerPushDevice(active.token, device, {
        signal: controller.signal,
      });
      if (postAbort === controller) {
        postAbort = null;
      }
      if (current(started) === null) {
        if (response.ok && (account === null || account.accountId !== active.accountId)) {
          // Answered after the account changed: undo it before the next write.
          const cleanup = await api.unregisterPushDevice(active.token, device);
          if (cleanup.ok) {
            cleanedSessions.add(active.token);
          }
        }
        return;
      }
      if (response.ok) {
        registeredFor = { accountId: active.accountId, token: active.token };
        cleanedSessions.delete(active.token);
        update({ registered: true, registering: false, problem: null });
        return;
      }
      if (response.error.kind === "unauthorized") {
        services.onSessionEnded(active.accountId);
      }
      update({ registered: false, registering: false, problem: failureSentence(response.error) });
    });
  };

  const handleTap = (tap: PushTap | null) => {
    if (tap === null || handledTaps.has(tap.id)) {
      return;
    }
    handledTaps.add(tap.id);
    const target = pushTargetOf(tap.data);
    if (target !== undefined) {
      services.onTap(target);
    }
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Starts hearing taps and deciding banners; reads the permission again when the app comes back. */
    start: () => {
      if (!platform.available || stopTaps !== null) {
        return;
      }
      platform.setPresenter((data) => {
        services.onPushArrived();
        return shouldPresent(pushTargetOf(data), focusClaims.at(-1)?.focus ?? null);
      });
      stopTaps = platform.subscribeTaps(handleTap);
      void platform
        .lastTap()
        .then(handleTap)
        .catch(() => undefined);
      stopActivity = services.appActivity.subscribe((state) => {
        if (state === "active") {
          // The person may have changed notification permission in Settings meanwhile.
          void register();
        }
      });
    },

    stop: () => {
      stopTaps?.();
      stopTaps = null;
      stopActivity?.();
      stopActivity = null;
    },

    /**
     * Binds pushes to the signed-in account's session, or to none. Any
     * other binding aborts a `POST` in flight at once and registers this
     * phone for the new one, when notifications are allowed.
     */
    bindAccount: (next: AccountBinding | null) => {
      if (sameAccountBinding(account, next)) {
        return;
      }
      abortPost();
      generation += 1;
      account = next;
      registeredFor = null;
      update({ registered: false, registering: false, problem: null });
      if (next !== null) {
        void register();
      }
    },

    /** Asks the OS for notification permission (the prompt's "Turn on"), then registers. */
    requestPermission: async () => {
      if (!platform.available) {
        return;
      }
      const started = generation;
      const permission = await platform.requestPermission().catch(() => null);
      if (current(started) === null) {
        return;
      }
      if (permission === null) {
        update({ problem: pushSetUpProblem });
        return;
      }
      update({ permission });
      await register();
    },

    /** Reads permission again, registering when notifications are allowed: a screen opened. */
    refreshPermission: () => register(),

    /** Registers again: "Try again" when notifications are allowed but the server never heard. */
    retry: () => {
      registeredFor = null;
      update({ problem: null });
      return register();
    },

    openSettings: () => platform.openSettings().catch(() => undefined),

    dismissProblem: () => {
      update({ problem: null });
    },

    /** "Not now" on the push prompt. */
    dismissPrompt: () => {
      update({ promptDismissed: true });
      services.rememberPromptDismissed();
    },

    /** What this phone kept of "Not now", when it opened. */
    restorePromptDismissed: (dismissed: boolean) => {
      if (dismissed !== snapshot.promptDismissed) {
        update({ promptDismissed: dismissed });
      }
    },

    /**
     * Stops pushes to this phone for the session `sessionToken`, before it
     * signs out. Answers `null` at once on a device without pushes.
     */
    unregister: (sessionToken: string): Promise<void> | null => {
      abortPost();
      generation += 1;
      registeredFor = null;
      if (account?.token === sessionToken) {
        account = null;
      }
      if (!platform.available) {
        return null;
      }
      update({ registered: false, registering: false });
      return (async () => {
        let timedOut = false;
        const fallback: { cancel: () => void } = { cancel: () => undefined };
        const cap: { cancel: () => void } = { cancel: () => undefined };
        const capped = new Promise<void>((resolve) => {
          cap.cancel = services.setTimer(() => {
            timedOut = true;
            resolve();
          }, unregisterTimeoutMs);
        });
        const work = (async () => {
          // A token is read even when alerts were turned off in device settings.
          const token = deviceToken ?? (await readToken());
          if (token === null || timedOut) {
            return;
          }
          const device = { platform: platform.devicePlatform, token, environment } as const;
          const sendDelete = async () => {
            if (cleanedSessions.has(sessionToken)) {
              return;
            }
            const result = await api.unregisterPushDevice(sessionToken, device);
            if (result.ok) {
              cleanedSessions.add(sessionToken);
            }
          };
          let deleteStarted = false;
          const queued = serializeWrite(() => {
            deleteStarted = true;
            return sendDelete();
          });
          fallback.cancel = services.setTimer(
            () => {
              if (!deleteStarted) {
                // An earlier write still holds the queue: send it now too.
                void sendDelete().catch(() => undefined);
              }
            },
            Math.floor(unregisterTimeoutMs / 2),
          );
          await queued;
        })();
        try {
          await Promise.race([work, capped]);
        } finally {
          fallback.cancel();
          cap.cancel();
        }
      })();
    },

    /**
     * A screen shows a channel, or a thread: its own pushes need no banner
     * while it does. The answer lets the claim go.
     */
    claimFocus: (focus: PushFocus) => {
      nextClaim += 1;
      const id = nextClaim;
      focusClaims = [...focusClaims, { id, focus }];
      return () => {
        focusClaims = focusClaims.filter((claim) => claim.id !== id);
      };
    },

    /**
     * Sets the app icon's badge to the server's count (`badgeController.ts`).
     * Never skipped as unchanged: pushes set the icon while the app was away.
     */
    syncBadge: (count: number) => {
      if (platform.available) {
        void platform.setBadge(count).catch(() => undefined);
      }
    },
  };
};

export type PushController = ReturnType<typeof createPushController>;
