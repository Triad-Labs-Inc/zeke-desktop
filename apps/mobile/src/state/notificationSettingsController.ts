import {
  type NotificationSettingsValues,
  type PausePreset,
  pausedUntilOf,
} from "@zeke/shared/notifySettings";
import type { ApiClient } from "../lib/apiClient.ts";
import { failureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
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

  let refreshNow = coalesced(load);

  const bind = (next: WorkspaceBinding | null) => {
    const nextAccount = next === null ? null : { accountId: next.accountId, token: next.token };
    if (account?.accountId === nextAccount?.accountId && account?.token === nextAccount?.token) {
      return;
    }
    generation += 1;
    refreshNow = coalesced(load);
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

  /** Shows `change` at once and saves the settings whole. */
  const change = async (
    edit: Partial<NotificationSettingsValues>,
  ): Promise<ActionResult<NotificationSettingsValues>> => {
    const bound = account;
    const shown = snapshot.settings;
    if (bound === null || shown === null) {
      return { ok: false, problem: "Your settings are still loading. Try again in a moment." };
    }
    const started = generation;
    saveVersion += 1;
    const version = saveVersion;
    const next = { ...shown, ...edit };
    later = {
      notifyReactions: later.notifyReactions || edit.notifyReactions !== undefined,
      pausedUntil: later.pausedUntil || edit.pausedUntil !== undefined,
    };
    update({ settings: next, saving: true, problem: null });
    const result = await api.saveNotificationSettings(bound.token, saveRequestOf(next, later));
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (version !== saveVersion) {
      // A newer change is being saved; keep any confirmed server state from this one,
      // and let the latest save decide what shows.
      if (result.ok) {
        confirmed = settingsValuesOf(result.value);
        return { ok: true, value: confirmed };
      }
      return { ok: false, problem: failureSentence(result.error) };
    }
    if (!result.ok) {
      if (result.error.kind === "unauthorized") {
        services.onSessionEnded(bound.accountId);
      }
      const problem = failureSentence(result.error);
      update({ settings: confirmed, saving: false, problem });
      return { ok: false, problem };
    }
    confirmed = settingsValuesOf(result.value);
    later = {
      notifyReactions: later.notifyReactions || result.value.notifyReactions !== undefined,
      pausedUntil: later.pausedUntil || result.value.pausedUntil !== undefined,
    };
    update({ settings: confirmed, saving: false, problem: null });
    return { ok: true, value: confirmed };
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
        detach = services.workspace.attach({ bind, heard, liveStatus: () => undefined });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      generation += 1;
      account = null;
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
