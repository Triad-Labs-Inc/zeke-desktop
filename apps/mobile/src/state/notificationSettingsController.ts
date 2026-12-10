import type { NotificationSettingsValues } from "@zeke/shared/notifySettings";
import type { ApiClient } from "../lib/apiClient.ts";
import { failureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import {
  mergedEdits,
  saveRequestOf,
  type SettingsEdits,
  shownSettings,
} from "../lib/notificationSettingsModel.ts";
import type { ServerNotificationSettings } from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";

/**
 * The account's notification settings, for every workspace and device:
 * read when a screen first asks, saved whole on every change, read again
 * when another device saves (`NotificationSettingsChanged`) or the live
 * room reconnects.
 *
 * Saves never race reads, and never race each other:
 *
 * - One `PUT` at a time. Edits made while one is in flight wait in
 *   `pendingSave`, merged, and go in the next.
 * - A read never lands over an edit. While a save is in flight or waiting,
 *   a notice or a reconnect only notes `refreshAfterSave`; a read that was
 *   already in flight when an edit came drops its answer (`saveVersion`).
 *   Once the saves drain, one clean read runs if any was asked.
 * - A `PUT` of an earlier binding still in flight (a new token for the
 *   same person) finishes before this binding writes or reads.
 */

export interface AccountBinding {
  readonly accountId: string;
  readonly token: string;
}

export interface NotificationSettingsSnapshot {
  /** `idle` until a screen asks; `failed` when the first read failed. */
  readonly status: "idle" | "loading" | "ready" | "failed";
  /** The settings shown: the server's with the person's edits on top, or `null` before the first read. */
  readonly settings: NotificationSettingsValues | null;
  readonly saving: boolean;
  readonly problem: string | null;
}

export interface NotificationSettingsServices {
  readonly api: ApiClient;
  readonly onSessionEnded: (accountId: string) => void;
}

const initialSnapshot: NotificationSettingsSnapshot = {
  status: "idle",
  settings: null,
  saving: false,
  problem: null,
};

/** Whether two bindings are the same account with the same session. */
export const sameAccountBinding = (a: AccountBinding | null, b: AccountBinding | null) =>
  a === b || (a !== null && b !== null && a.accountId === b.accountId && a.token === b.token);

export const saveProblem = "Couldn't save your notification settings. Try again.";

export const createNotificationSettingsController = (services: NotificationSettingsServices) => {
  const { api } = services;
  let snapshot: NotificationSettingsSnapshot = initialSnapshot;
  let binding: AccountBinding | null = null;
  let generation = 0;
  let server: ServerNotificationSettings | null = null;
  /** Edits not yet sent, merged. */
  let pendingSave: SettingsEdits | null = null;
  /** The edits of the `PUT` in flight. */
  let inFlight: SettingsEdits | null = null;
  let saving = false;
  /** Grows with every edit and every `PUT`: a read that started before drops its answer. */
  let saveVersion = 0;
  let refreshAfterSave = false;
  /** The last `PUT` sent, whatever binding sent it, so no two ever overlap. */
  let lastWrite: Promise<unknown> = Promise.resolve();
  let connected = false;
  const listeners = new Set<() => void>();

  const update = (change: Partial<NotificationSettingsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const busy = () => saving || pendingSave !== null;

  const shown = () => (server === null ? null : shownSettings(server, inFlight, pendingSave));

  const load = async (): Promise<void> => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    if (busy()) {
      refreshAfterSave = true;
      return;
    }
    const loadSaveVersion = saveVersion;
    await lastWrite;
    if (current(started) === null) {
      return;
    }
    if (busy()) {
      refreshAfterSave = true;
      return;
    }
    if (snapshot.status !== "ready") {
      update({ status: "loading" });
    }
    const result = await api.getNotificationSettings(bound.token);
    if (current(started) === null) {
      return;
    }
    if (busy()) {
      // An edit came while this read was in flight: its answer may predate
      // the save, so read once more after the saves drain.
      refreshAfterSave = true;
      return;
    }
    if (loadSaveVersion !== saveVersion) {
      // A save started and finished while this read was in flight.
      return load();
    }
    if (!result.ok) {
      if (result.error.kind === "unauthorized") {
        services.onSessionEnded(bound.accountId);
      }
      update({
        status: server === null ? "failed" : "ready",
        problem: failureSentence(result.error),
      });
      return;
    }
    server = result.value;
    update({ status: "ready", settings: shown(), problem: null });
  };

  let refresh = coalesced(load);

  /** Sends the waiting edits, one `PUT` at a time, until none wait. */
  const drain = async (started: number) => {
    if (saving) {
      return;
    }
    saving = true;
    update({ saving: true });
    try {
      while (pendingSave !== null) {
        await lastWrite;
        const bound = current(started);
        const base = server;
        if (bound === null || base === null || pendingSave === null) {
          return;
        }
        const edits: SettingsEdits = pendingSave;
        pendingSave = null;
        inFlight = edits;
        saveVersion += 1;
        const request = api.saveNotificationSettings(bound.token, saveRequestOf(base, edits));
        lastWrite = request;
        const result = await request;
        if (current(started) === null) {
          return;
        }
        inFlight = null;
        if (result.ok) {
          server = result.value;
          update({ settings: shown(), problem: null });
        } else {
          if (result.error.kind === "unauthorized") {
            services.onSessionEnded(bound.accountId);
          }
          // The edit did not stick: show what the server has, with any later edits.
          update({ settings: shown(), problem: saveProblem });
        }
      }
    } finally {
      if (current(started) !== null) {
        saving = false;
        update({ saving: false });
        if (refreshAfterSave) {
          refreshAfterSave = false;
          void refresh();
        }
      }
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
     * Binds the settings to an account's session, or to none. Another
     * account, or a new token, starts over: nothing of the last binding
     * shows or saves, though its `PUT` in flight still finishes first.
     */
    bind: (next: AccountBinding | null) => {
      if (sameAccountBinding(binding, next)) {
        return;
      }
      const wasAsked = snapshot.status !== "idle";
      const sameAccount = binding !== null && next !== null && binding.accountId === next.accountId;
      generation += 1;
      binding = next;
      refresh = coalesced(load);
      server = null;
      pendingSave = null;
      inFlight = null;
      saving = false;
      refreshAfterSave = false;
      saveVersion += 1;
      update(initialSnapshot);
      if (next !== null && sameAccount && wasAsked) {
        void refresh();
      }
    },

    /** A screen shows the settings: read them the first time. */
    ensureLoaded: () => {
      if (binding !== null && (snapshot.status === "idle" || snapshot.status === "failed")) {
        void refresh();
      }
    },

    /** Reads them again: "Try again" after a failed read. */
    refresh: () => refresh(),

    /** Changes some fields at once and saves them, after any save in flight. */
    edit: (change: SettingsEdits) => {
      if (binding === null || server === null) {
        return;
      }
      pendingSave = mergedEdits(pendingSave, change);
      saveVersion += 1;
      update({ settings: shown(), problem: null });
      void drain(generation);
    },

    dismissProblem: () => {
      update({ problem: null });
    },

    /** The room's notices: another device saved the settings. */
    heard: (notice: LiveNotice) => {
      if (notice["_tag"] !== "NotificationSettingsChanged" || snapshot.status === "idle") {
        return;
      }
      if (busy()) {
        refreshAfterSave = true;
        return;
      }
      void refresh();
    },

    /** A reconnect may have missed a notice: read again. */
    liveStatus: (status: LiveStatus) => {
      const reconnected = status === "connected" && !connected;
      connected = status === "connected";
      if (!reconnected || binding === null || snapshot.status !== "ready") {
        return;
      }
      if (busy()) {
        refreshAfterSave = true;
        return;
      }
      void refresh();
    },
  };
};

export type NotificationSettingsController = ReturnType<
  typeof createNotificationSettingsController
>;
