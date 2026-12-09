import {
  type NotificationSettingsValues,
  type PausePreset,
  pausedUntilOf,
} from "@zeke/shared/notifySettings";
import type { ApiClient } from "../lib/apiClient.ts";
import { failureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import {
  type LaterFields,
  laterFieldsOf,
  saveRequestOf,
  settingsValuesOf,
} from "../lib/notificationSettingsModel.ts";
import { coalesced } from "./coalesced.ts";
import {
  type ActionResult,
  switchedProblem,
  type WorkspaceBinding,
  type WorkspaceController,
} from "./workspaceController.ts";

/**
 * The account's notification settings: one for all its workspaces and
 * devices. Bound with the workspace for its account and token only, so
 * moving between workspaces of one account keeps them, and another account
 * starts over: one account's settings never show under another's. It reads
 * them again when the room says they changed on another device.
 *
 * A change shows at once and is saved whole; a refusal puts back what the
 * server last kept.
 */

export interface NotificationSettingsServices {
  readonly api: ApiClient;
  readonly workspace: Pick<WorkspaceController, "attach">;
  readonly onSessionEnded: (accountId: string) => void;
  readonly now: () => number;
}

export interface NotificationSettingsSnapshot {
  readonly status: "idle" | "loading" | "ready";
  /** What the screen shows, a change not yet answered included; `null` until first read. */
  readonly settings: NotificationSettingsValues | null;
  readonly saving: boolean;
  readonly problem: string | null;
}

const initialSnapshot: NotificationSettingsSnapshot = {
  status: "idle",
  settings: null,
  saving: false,
  problem: null,
};

interface AccountBinding {
  readonly accountId: string;
  readonly token: string;
}

const settleWaiters = (
  waiters: ReadonlyArray<(result: ActionResult<NotificationSettingsValues>) => void>,
  result: ActionResult<NotificationSettingsValues>,
) => {
  for (const resolve of waiters) {
    resolve(result);
  }
};

export const createNotificationSettingsController = (services: NotificationSettingsServices) => {
  const { api } = services;
  let snapshot: NotificationSettingsSnapshot = initialSnapshot;
  let account: AccountBinding | null = null;
  let generation = 0;
  /** Grows with every save, so a read or an answer older than the latest save is dropped. */
  let saveVersion = 0;
  /** What the server last kept, to put back after a refusal. */
  let confirmed: NotificationSettingsValues | null = null;
  let later: LaterFields = { notifyReactions: false, pausedUntil: false };
  /** Pending edits queued while a save is already in flight, so saves never overtake each other. */
  let pendingSave: NotificationSettingsValues | null = null;
  let pendingWaiters: Array<(result: ActionResult<NotificationSettingsValues>) => void> = [];
  let connected = false;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<NotificationSettingsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? account : null);

  const load = async () => {
    const started = generation;
    const version = saveVersion;
    const bound = account;
    if (bound === null) {
      return;
    }
    const result = await api.getNotificationSettings(bound.token);
    if (current(started) === null || version !== saveVersion) {
      return;
    }
    if (!result.ok) {
      if (result.error.kind === "unauthorized") {
        services.onSessionEnded(bound.accountId);
      }
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    confirmed = settingsValuesOf(result.value);
    later = laterFieldsOf(result.value);
    update({ status: "ready", settings: confirmed, problem: null });
  };

  /** Sends queued edits one PUT at a time so quick edits never overwrite each other out of order. */
  const flushSaves = async () => {
    while (pendingSave !== null) {
      const started = generation;
      const version = saveVersion;
      const bound = account;
      const toSave = pendingSave;
      const waiters = pendingWaiters;
      pendingSave = null;
      pendingWaiters = [];
      if (bound === null) {
        settleWaiters(waiters, { ok: false, problem: switchedProblem });
        return;
      }
      const result = await api.saveNotificationSettings(bound.token, saveRequestOf(toSave, later));
      if (current(started) === null) {
        settleWaiters(waiters, { ok: false, problem: switchedProblem });
        return;
      }
      if (!result.ok) {
        if (result.error.kind === "unauthorized") {
          services.onSessionEnded(bound.accountId);
        }
        const problem = failureSentence(result.error);
        settleWaiters(waiters, { ok: false, problem });
        if (pendingSave === null && version === saveVersion) {
          update({ settings: confirmed, saving: false, problem });
        }
        continue;
      }
      confirmed = settingsValuesOf(result.value);
      later = {
        notifyReactions: later.notifyReactions || result.value.notifyReactions !== undefined,
        pausedUntil: later.pausedUntil || result.value.pausedUntil !== undefined,
      };
      settleWaiters(waiters, { ok: true, value: confirmed });
      if (pendingSave === null && version === saveVersion) {
        update({ settings: confirmed, saving: false, problem: null });
      }
    }
  };

  let refreshNow = coalesced(load);
  let runSaves = coalesced(flushSaves);

  const bind = (next: WorkspaceBinding | null) => {
    const nextAccount = next === null ? null : { accountId: next.accountId, token: next.token };
    if (account?.accountId === nextAccount?.accountId && account?.token === nextAccount?.token) {
      return;
    }
    generation += 1;
    refreshNow = coalesced(load);
    runSaves = coalesced(flushSaves);
    const abandoned = pendingWaiters;
    pendingSave = null;
    pendingWaiters = [];
    settleWaiters(abandoned, { ok: false, problem: switchedProblem });
    const sameAccount = account !== null && account.accountId === nextAccount?.accountId;
    account = nextAccount;
    if (!sameAccount) {
      confirmed = null;
      later = { notifyReactions: false, pausedUntil: false };
      update(initialSnapshot);
    } else if (snapshot.saving) {
      update({ saving: false });
    }
    if (nextAccount !== null) {
      update({ status: snapshot.status === "ready" ? "ready" : "loading" });
      void refreshNow();
    }
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] === "NotificationSettingsChanged" && account !== null) {
      void refreshNow();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !connected;
    connected = status === "connected";
    if (reconnected && account !== null && snapshot.status === "ready" && !snapshot.saving) {
      void refreshNow();
    }
  };

  /** Shows `change` at once and queues the whole-object save sequentially. */
  const change = (
    edit: Partial<NotificationSettingsValues>,
  ): Promise<ActionResult<NotificationSettingsValues>> => {
    const bound = account;
    const shown = snapshot.settings;
    if (bound === null || shown === null) {
      return Promise.resolve({
        ok: false,
        problem: "Your settings are still loading. Try again in a moment.",
      });
    }
    saveVersion += 1;
    const next = { ...shown, ...edit };
    later = {
      notifyReactions: later.notifyReactions || edit.notifyReactions !== undefined,
      pausedUntil: later.pausedUntil || edit.pausedUntil !== undefined,
    };
    pendingSave = next;
    update({ settings: next, saving: true, problem: null });
    return new Promise<ActionResult<NotificationSettingsValues>>((resolve) => {
      pendingWaiters.push(resolve);
      void runSaves();
    });
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start: () => {
      if (detach === null) {
        detach = services.workspace.attach({ bind, heard, liveStatus });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      connected = false;
      generation += 1;
      account = null;
      const abandoned = pendingWaiters;
      pendingSave = null;
      pendingWaiters = [];
      settleWaiters(abandoned, { ok: false, problem: switchedProblem });
    },

    /** Reads the settings again: "Try again". */
    refresh: () => refreshNow(),

    change,

    /** Pauses notifications on every device of the account, from now. */
    pause: (preset: PausePreset) => change({ pausedUntil: pausedUntilOf(preset, services.now()) }),

    /** Ends a pause now: an explicit `null`, which the server reads as "not paused". */
    resume: () => change({ pausedUntil: null }),

    dismissProblem: () => {
      update({ problem: null });
    },
  };
};

export type NotificationSettingsController = ReturnType<
  typeof createNotificationSettingsController
>;
