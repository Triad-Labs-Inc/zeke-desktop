import type { ApiClient } from "../lib/apiClient.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import {
  dismissActionIdentifier,
  type NotificationLike,
  type NotificationResponseLike,
  type PushFocus,
  type PushPermission,
  type PushTarget,
  pushEnvironmentOf,
  pushTargetOf,
  readApnsToken,
  shouldPresent,
} from "../lib/pushNotifications.ts";
import type { ActionResult } from "./workspaceController.ts";

/**
 * This phone's pushes: its APNs token registered for the signed-in
 * account, taps that open a channel or thread, which notifications show
 * while the app is open, and the number on the app's icon. Plain
 * TypeScript over a thin `expo-notifications` adapter
 * (`platform/expoNotifications.ts`), so every rule runs in Vitest.
 *
 * iOS is never asked for permission before someone is signed in: a bound
 * account only checks it quietly and registers when it was given already;
 * asking is `enablePush`, which the person starts. A token, the session's
 * or the phone's, is never logged.
 */

/** The adapter over `expo-notifications`; tests pass a fake. */
export interface PushPlatform {
  /** A development run (Xcode debug, Metro): its token is for APNs' sandbox gateway. */
  readonly isDevRuntime: boolean;
  readonly getPermission: () => Promise<PushPermission>;
  readonly requestPermission: () => Promise<PushPermission>;
  /** The native APNs device token's data (`getDevicePushTokenAsync`), never an Expo push token. */
  readonly getDeviceToken: () => Promise<unknown>;
  readonly onTokenChange: (listener: (data: unknown) => void) => () => void;
  readonly setBadgeCount: (count: number) => Promise<void>;
  /** How a notification that arrives while the app is open is shown: `true` shows it. */
  readonly setForegroundPresenter: (decide: (notification: NotificationLike) => boolean) => void;
  /** The tap that opened the app, if one did. */
  readonly lastResponse: () => Promise<NotificationResponseLike | null>;
  readonly onResponse: (listener: (response: NotificationResponseLike) => void) => () => void;
  readonly openSettings: () => Promise<void>;
}

/** A platform without pushes (tests of other things, or a build without the module). */
export const noPushPlatform: PushPlatform = {
  isDevRuntime: true,
  getPermission: () => Promise.resolve("undetermined"),
  requestPermission: () => Promise.resolve("undetermined"),
  getDeviceToken: () => Promise.resolve(null),
  onTokenChange: () => () => undefined,
  setBadgeCount: () => Promise.resolve(),
  setForegroundPresenter: () => undefined,
  lastResponse: () => Promise.resolve(null),
  onResponse: () => () => undefined,
  openSettings: () => Promise.resolve(),
};

export interface PushServices {
  readonly api: ApiClient;
  readonly platform: PushPlatform;
  readonly setTimer: SetTimer;
  /** A tap's target, read and checked for shape only: the session decides whether it may open. */
  readonly onTarget: (target: PushTarget) => void;
}

/** The signed-in account a token is registered for. */
export interface PushAccount {
  readonly accountId: string;
  readonly token: string;
}

export interface PushSnapshot {
  /** `unknown` until iOS answered once. */
  readonly permission: PushPermission | "unknown";
  /** Whether this phone's token is registered for the account now signed in. */
  readonly registered: boolean;
  readonly enabling: boolean;
  readonly problem: string | null;
}

const initialSnapshot: PushSnapshot = {
  permission: "unknown",
  registered: false,
  enabling: false,
  problem: null,
};

/** How long signing out waits for the token's removal before going on without it. */
export const unregisterTimeoutMs = 3000;

const deniedProblem = "Notifications are off for Zeke in iOS Settings.";
const tokenProblem = "Zeke couldn't set up notifications on this iPhone. Try again.";

export const createPushController = (services: PushServices) => {
  const { api, platform } = services;
  const environment = pushEnvironmentOf(platform.isDevRuntime);
  let snapshot: PushSnapshot = initialSnapshot;
  let account: PushAccount | null = null;
  let generation = 0;
  /** This phone's APNs token, once iOS gave it; kept across accounts to unregister it. */
  let deviceToken: string | null = null;
  /** `<account> <token>` registered last, so the same pair is not sent twice. */
  let registeredFor: string | null = null;
  /** Taps already handled: the launching tap may come from both the launch and the listener. */
  const handled = new Set<string>();
  /** The channels and threads screens show, the top one last. */
  let focusClaims: ReadonlyArray<PushFocus> = [];
  let badge: number | null = null;
  let stops: Array<() => void> = [];
  /** Serializes all POST/DELETE /api/push/devices writes so the final server write always matches the active account. */
  let deviceWrite: Promise<void> = Promise.resolve();
  /** Session token whose stale registration was just cleaned up by `register`, avoiding a duplicate DELETE in `unregister`. */
  let cleanedSessionToken: string | null = null;
  const listeners = new Set<() => void>();

  const serializeWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = deviceWrite.then(work, work);
    deviceWrite = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const update = (change: Partial<PushSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? account : null);

  const readToken = async (): Promise<string | undefined> => {
    try {
      const token = readApnsToken(await platform.getDeviceToken());
      if (token !== undefined) {
        deviceToken = token;
      }
      return token;
    } catch {
      return undefined;
    }
  };

  /** Registers this phone's token for the account bound in `started`. */
  const register = async (started: number): Promise<boolean> => {
    const bound = current(started);
    if (bound === null) {
      return false;
    }
    const token = await readToken();
    if (current(started) === null) {
      return false;
    }
    if (token === undefined) {
      update({ registered: false, problem: tokenProblem });
      return false;
    }
    const key = `${bound.accountId} ${token}`;
    if (registeredFor === key) {
      update({ registered: true, problem: null });
      return true;
    }
    const result = await serializeWrite(async () => {
      const active = current(started);
      if (active === null) {
        return null;
      }
      if (registeredFor === key) {
        return { ok: true as const };
      }
      cleanedSessionToken = null;
      const response = await api.registerPushDevice(active.token, { token, environment });
      if (response.ok) {
        if (current(started) !== null) {
          registeredFor = key;
        } else if (account === null || account.accountId !== active.accountId) {
          // Account signed out or switched while POST was in flight: clean up the stale
          // registration before releasing the write queue so a delayed POST never leaves
          // pushes attached to a signed-out or inactive account.
          registeredFor = null;
          const cleanup = await api
            .unregisterPushDevice(active.token, { token, environment })
            .catch(() => undefined);
          if (cleanup?.ok) {
            cleanedSessionToken = active.token;
          }
        }
      }
      return response;
    });
    if (result === null || current(started) === null) {
      return false;
    }
    if (!result.ok) {
      update({ registered: false, problem: tokenProblem });
      return false;
    }
    update({ registered: true, problem: null });
    return true;
  };

  /** A bound account: register only if iOS already allows notifications. */
  const syncQuietly = async (started: number) => {
    const permission = await platform.getPermission().catch(() => "undetermined" as const);
    if (current(started) === null) {
      return;
    }
    update({ permission });
    if (permission === "granted") {
      await register(started);
    }
  };

  const receive = (response: NotificationResponseLike) => {
    const id = response.notification.request.identifier;
    if (handled.has(id) || response.actionIdentifier === dismissActionIdentifier) {
      return;
    }
    handled.add(id);
    const target = pushTargetOf(response.notification);
    if (target !== undefined) {
      services.onTarget(target);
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

    /**
     * Listens for taps, the launching one included, and for a new token,
     * and decides how notifications show while the app is open. Asks iOS
     * for nothing.
     */
    start: async () => {
      if (stops.length > 0) {
        return;
      }
      platform.setForegroundPresenter((notification) =>
        shouldPresent(pushTargetOf(notification), focusClaims.at(-1) ?? null),
      );
      stops = [
        platform.onResponse(receive),
        platform.onTokenChange((data) => {
          const token = readApnsToken(data);
          if (token === undefined || token === deviceToken) {
            return;
          }
          deviceToken = token;
          registeredFor = null;
          if (account !== null) {
            void register(generation);
          }
        }),
      ];
      const launching = await platform.lastResponse().catch(() => null);
      if (launching !== null) {
        receive(launching);
      }
    },

    stop: () => {
      for (const stop of stops) {
        stop();
      }
      stops = [];
    },

    /**
     * The account signed in now, or `null`. Another account registers the
     * same token, which the server moves to it from the one before.
     */
    bindAccount: (next: PushAccount | null) => {
      if (account?.accountId === next?.accountId && account?.token === next?.token) {
        return;
      }
      generation += 1;
      account = next;
      update({ registered: false, enabling: false, problem: null });
      if (next === null) {
        void syncBadgeTo(0);
        return;
      }
      void syncQuietly(generation);
    },

    /** The person asked for notifications: iOS asks them, then the token is registered. */
    enablePush: async (): Promise<ActionResult> => {
      if (account === null) {
        return { ok: false, problem: "Sign in to turn on notifications." };
      }
      if (snapshot.enabling) {
        return { ok: false, problem: "Wait a moment and try again." };
      }
      const started = generation;
      update({ enabling: true, problem: null });
      const permission = await platform.requestPermission().catch(() => "denied" as const);
      if (current(started) === null) {
        return { ok: false, problem: "Your account changed before this finished." };
      }
      update({ permission });
      if (permission !== "granted") {
        update({ enabling: false, problem: deniedProblem });
        return { ok: false, problem: deniedProblem };
      }
      const registered = await register(started);
      if (current(started) !== null) {
        update({ enabling: false });
      }
      return registered ? { ok: true, value: undefined } : { ok: false, problem: tokenProblem };
    },

    /** iOS's permission may have changed in Settings: ask again quietly, as the app comes back. */
    recheck: () => {
      if (account !== null) {
        void syncQuietly(generation);
      }
    },

    /**
     * Removes this phone's token from the signing-out account, with its
     * session token, before that session ends. Reads the APNs token even
     * when alert permission was turned off in iOS Settings so a signed-out
     * account never keeps receiving pushes. Best effort: waits at most
     * `unregisterTimeoutMs`, so signing out offline never hangs.
     */
    unregister: (sessionToken: string): Promise<void> | null => {
      generation += 1;
      registeredFor = null;
      if (account?.token === sessionToken) {
        account = null;
      }
      if (platform === noPushPlatform) {
        return null;
      }
      return new Promise<void>((resolve) => {
        let settled = false;
        let queuedStarted = false;
        let cancelTotal: (() => void) | null = null;
        let cancelFallback: (() => void) | null = null;
        const finish = () => {
          if (!settled) {
            settled = true;
            cancelTotal?.();
            cancelFallback?.();
            resolve();
          }
        };
        const removeDevice = async () => {
          const token = deviceToken ?? (await readToken()) ?? null;
          if (token !== null && !settled) {
            registeredFor = null;
            await api
              .unregisterPushDevice(sessionToken, { token, environment })
              .catch(() => undefined);
          }
        };
        cancelTotal = services.setTimer(finish, unregisterTimeoutMs);
        // Wait up to half the sign-out window for an in-flight write to finish so
        // POST -> DELETE stays serialized; if the queue is still blocked then, send
        // DELETE directly while this session token is still valid, while still
        // waiting (up to unregisterTimeoutMs) so a late POST finishing before
        // sign-out is also cleaned up before the session is revoked.
        cancelFallback = services.setTimer(
          () => {
            if (settled || queuedStarted) {
              return;
            }
            void removeDevice();
          },
          Math.floor(unregisterTimeoutMs / 2),
        );
        void serializeWrite(async () => {
          if (settled) {
            return;
          }
          queuedStarted = true;
          cancelFallback?.();
          if (cleanedSessionToken === sessionToken) {
            cleanedSessionToken = null;
            return;
          }
          await removeDevice();
        }).finally(() => {
          if (queuedStarted) {
            finish();
          }
        });
      });
    },

    /** A screen shows `focus`; the answer lets it go. */
    claimFocus: (focus: PushFocus) => {
      focusClaims = [...focusClaims, focus];
      return () => {
        const index = focusClaims.lastIndexOf(focus);
        if (index !== -1) {
          focusClaims = focusClaims.toSpliced(index, 1);
        }
      };
    },

    /** The number on the app's icon; set only when it changed. */
    syncBadge: (count: number) => syncBadgeTo(count),

    openSettings: () => platform.openSettings().catch(() => undefined),

    dismissProblem: () => {
      update({ problem: null });
    },
  };

  async function syncBadgeTo(count: number) {
    const next = Math.max(0, Math.floor(count));
    if (next === badge) {
      return;
    }
    badge = next;
    await platform.setBadgeCount(next).catch(() => undefined);
  }
};

export type PushController = ReturnType<typeof createPushController>;
