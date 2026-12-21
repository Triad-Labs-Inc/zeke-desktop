import {
  accountConsentOf,
  type AnalyticsConsent,
  consentAllows,
  readAccountConsents,
  undeliveredAccountIds,
  undeliveredChoice,
  withActiveAccount,
  withChoice,
  withoutAccount,
  withServerChoice,
} from "@zeke/shared/analyticsConsent";
import type { ApiClient } from "../lib/apiClient.ts";
import { type CacheDb, deviceMetaKeys } from "../lib/cacheDb.ts";
import type { SetTimer } from "../lib/liveRoom.ts";

/**
 * Whether this phone may send diagnostics and record session replays: the
 * phone's own switch and what it knows of each account's choice, kept in
 * `device_meta` and in step with the server by the rules of
 * `@zeke/shared/analyticsConsent`. The desktop's `Telemetry.ts` and
 * `consentSync.ts` do the same.
 *
 * A choice holds here the moment it is made and is sent afterwards, one
 * call at a time so two choices reach the server in order; a call that
 * failed is made again after a pause that grows. That goes for every account
 * signed in here, whichever is in use. A phone that cannot read
 * what it kept stays off for the run and tells the server nothing: it does
 * not know the person's choice.
 *
 * Session replay is off until the person asks for it, and the answer is for
 * the account that gave it: it is taken back when another account, or none,
 * is in use, and when diagnostics go off for the account, here or on another
 * device. It never comes back by itself.
 */

export interface DiagnosticsSnapshot {
  /** Whether diagnostics may leave the phone for `telemetryAccountId`. */
  readonly telemetryEnabled: boolean;
  /**
   * The account `telemetryEnabled` speaks for, or `null` for nobody signed
   * in. While another one is signed in, its choice is not known yet.
   */
  readonly telemetryAccountId: string | null;
  /** Whether masked session replay was asked for; never `true` with diagnostics off. */
  readonly sessionReplayEnabled: boolean;
  /** Shown when a choice took effect for this run but could not be saved. */
  readonly telemetrySaveProblem: string | null;
}

export interface DiagnosticsServices {
  /** Whether this build can send diagnostics at all; otherwise nothing is read, kept or synced. */
  readonly available: boolean;
  readonly api: Pick<ApiClient, "getAnalyticsPreference" | "saveAnalyticsPreference">;
  /** The token of an account signed in on this phone, in use or not, or `null`. */
  readonly sessionToken: (accountId: string) => Promise<string | null>;
  readonly cache: () => CacheDb | null;
  readonly setTimer: SetTimer;
  readonly onSessionEnded: (accountId: string) => void;
  /** The snapshot changed other than inside `bind`. */
  readonly onChanged: () => void;
}

const firstPauseMs = 5_000;
const longestPauseMs = 10 * 60_000;

/** `again` after an answer, in case more changed meanwhile; `failed` for a call to make again later. */
type Outcome = "done" | "again" | "failed";

const saveProblemFor = (enabled: boolean) =>
  enabled
    ? "Diagnostics are on for this run, but Zeke could not save that choice. Try again."
    : "Diagnostics are off for this run, but Zeke could not save that choice. Try again.";

const replaySaveProblem =
  "Your session replay choice holds for this run, but Zeke could not save it. Try again.";

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const createDiagnosticsController = (services: DiagnosticsServices) => {
  const { available, api } = services;
  let consent: AnalyticsConsent = { device: true, accounts: {} };
  let sessionReplay = false;
  /** The account that asked for `sessionReplay`. */
  let replayAccountId: string | null = null;
  /** Whether `consent` is the person's: `false` until it is read, and when it could not be. */
  let known = false;
  let accountId: string | null = null;
  let token: string | null = null;
  let spokenFor: string | null = null;
  /** Accounts signed out here whose choice is still kept: in use a moment longer, or not delivered. */
  const signedOutIds = new Set<string>();
  let saveProblem: string | null = null;
  /** What to say if the state still cannot be saved; set by a choice, cleared by a save. */
  let unsaved: string | null = null;
  let saves = 0;
  /** The token whose account's choice was read already. */
  let readWith: string | null = null;
  let syncing = false;
  /** Something changed since the round of calls now out began. */
  let woken = false;
  let stopped = false;
  let pauseMs = firstPauseMs;
  let cancelRetry: (() => void) | undefined;

  const isOn = () => available && consentAllows(consent, spokenFor);
  const recordsReplay = () => isOn() && sessionReplay && replayAccountId === spokenFor;

  /** Keeps everything in one write, so the phone never holds half of a choice. */
  const save = async (): Promise<boolean> => {
    saves += 1;
    const current = saves;
    const done = await (
      services.cache()?.setDeviceMetaEntries({
        [deviceMetaKeys.telemetryEnabled]: consent.device ? "1" : "0",
        [deviceMetaKeys.telemetryAccounts]: JSON.stringify(consent.accounts),
        [deviceMetaKeys.sessionReplayEnabled]: sessionReplay ? "1" : "0",
        [deviceMetaKeys.sessionReplayAccountId]: replayAccountId ?? "",
      }) ?? Promise.reject(new Error("The cache is not open."))
    ).then(
      () => true,
      () => false,
    );
    // A later save holds everything this one did, and says how it went.
    if (current === saves) {
      if (done) {
        unsaved = null;
      }
      if (saveProblem !== unsaved) {
        saveProblem = unsaved;
        services.onChanged();
      }
    }
    return done;
  };

  /** Without the accounts signed out here, but for a choice the server still has to hear. */
  const withoutSignedOut = (current: AnalyticsConsent) =>
    [...signedOutIds].filter((id) => id !== accountId).reduce(withoutAccount, current);

  const learn = (change: AnalyticsConsent) => {
    const next = withoutSignedOut(change);
    const replay = sessionReplay && replayAccountId === accountId && consentAllows(next, accountId);
    if (next === consent && replay === sessionReplay) {
      return;
    }
    consent = next;
    sessionReplay = replay;
    for (const id of signedOutIds) {
      if (id !== accountId && accountConsentOf(consent, id) === undefined) {
        signedOutIds.delete(id);
      }
    }
    void save();
  };

  const speakFor = (id: string | null) => {
    spokenFor = id;
    if (id !== null && known) {
      learn(withActiveAccount(consent, id));
    }
  };

  const cancelPause = () => {
    cancelRetry?.();
    cancelRetry = undefined;
  };

  /** One call for the account in use, when one is due. */
  const syncActive = async (): Promise<Outcome> => {
    const id = accountId;
    const usedToken = token;
    if (id === null || usedToken === null) {
      return "done";
    }
    const waiting = undeliveredChoice(consent, id);
    if (waiting === undefined && readWith === usedToken) {
      return "done";
    }
    const result = await (waiting === undefined
      ? api.getAnalyticsPreference(usedToken)
      : api.saveAnalyticsPreference(usedToken, waiting));
    if (stopped) {
      return "done";
    }
    if (result.ok) {
      readWith = usedToken;
      // An account that signed out meanwhile stays forgotten.
      if (id === accountId || accountConsentOf(consent, id) !== undefined) {
        learn(withServerChoice(consent, id, result.value, waiting));
      }
      if (id === accountId) {
        speakFor(id);
        services.onChanged();
      }
      return "again";
    }
    if (id !== accountId || usedToken !== token) {
      return "again";
    }
    // Not heard of yet, the account counts as off: what waited for it is dropped.
    speakFor(id);
    services.onChanged();
    if (result.error.kind === "unauthorized") {
      services.onSessionEnded(id);
      return "done";
    }
    return "failed";
  };

  /** Sends what waits for an account signed in here but not in use; the one in use stays as it is. */
  const deliver = async (id: string): Promise<Outcome> => {
    const usedToken = await services.sessionToken(id).catch(() => undefined);
    const waiting = undeliveredChoice(consent, id);
    // Who is signed in may have changed during the last call, or the Keychain's answer.
    if (stopped || id === accountId || signedOutIds.has(id) || waiting === undefined) {
      return "done";
    }
    if (usedToken === undefined) {
      return "failed";
    }
    if (usedToken === null) {
      // Kept until the account signs in again, which binds it.
      return "done";
    }
    const result = await api.saveAnalyticsPreference(usedToken, waiting);
    if (stopped) {
      return "done";
    }
    if (!result.ok) {
      // An ended session is found out, and shown, once the person goes back to that account.
      return result.error.kind === "unauthorized" ? "done" : "failed";
    }
    if (accountConsentOf(consent, id) !== undefined) {
      learn(withServerChoice(consent, id, result.value, waiting));
    }
    if (id === accountId) {
      // It came into use during the call, so this was its answer too.
      readWith = usedToken;
      services.onChanged();
    }
    return "again";
  };

  /** Every account once: one whose call fails holds back no other. */
  const step = async (): Promise<Outcome> => {
    if (stopped || !available || !known) {
      return "done";
    }
    const outcomes = [await syncActive()];
    for (const id of undeliveredAccountIds(consent)) {
      outcomes.push(await deliver(id));
    }
    return outcomes.includes("failed") ? "failed" : outcomes.includes("again") ? "again" : "done";
  };

  const sync = async (): Promise<void> => {
    if (syncing) {
      return;
    }
    syncing = true;
    try {
      let outcome: Outcome;
      do {
        woken = false;
        outcome = await step();
        if (outcome !== "failed") {
          pauseMs = firstPauseMs;
        }
        // Until the server and the phone hold the same choices; stopped, a step does nothing.
      } while (woken || outcome === "again");
      if (!stopped && outcome === "failed") {
        cancelPause();
        cancelRetry = services.setTimer(() => {
          cancelRetry = undefined;
          void sync();
        }, pauseMs);
        pauseMs = Math.min(pauseMs * 2, longestPauseMs);
      }
    } finally {
      syncing = false;
    }
  };

  const syncNow = () => {
    cancelPause();
    pauseMs = firstPauseMs;
    woken = true;
    void sync();
  };

  /** A choice the person made here: it counts for whoever is signed in now. */
  const chosen = (problem: string): Promise<boolean> => {
    known = true;
    spokenFor = accountId;
    unsaved = problem;
    saveProblem = null;
    const saved = save();
    services.onChanged();
    syncNow();
    return saved;
  };

  return {
    getSnapshot: (): DiagnosticsSnapshot => ({
      telemetryEnabled: isOn(),
      telemetryAccountId: spokenFor,
      sessionReplayEnabled: recordsReplay(),
      telemetrySaveProblem: saveProblem,
    }),

    /** Reads what the phone kept. Anything unreadable may hold an "off", so it counts as one. */
    start: async () => {
      stopped = false;
      known = false;
      if (!available) {
        return;
      }
      const opened = services.cache();
      const kept =
        opened === null
          ? undefined
          : await Promise.all([
              opened.getDeviceMeta(deviceMetaKeys.telemetryEnabled),
              opened.getDeviceMeta(deviceMetaKeys.telemetryAccounts),
              opened.getDeviceMeta(deviceMetaKeys.sessionReplayEnabled),
              opened.getDeviceMeta(deviceMetaKeys.sessionReplayAccountId),
            ]).catch(() => undefined);
      const [device, accountsText, replay, replayAccount = ""] = kept ?? [];
      const accounts =
        accountsText === undefined ? {} : readAccountConsents(parsedJson(accountsText));
      if (kept === undefined || accounts === undefined) {
        consent = { device: false, accounts: {} };
        return;
      }
      known = true;
      consent = { device: device !== "0", accounts };
      sessionReplay = consent.device && replay === "1";
      replayAccountId = replayAccount === "" ? null : replayAccount;
      syncNow();
    },

    stop: () => {
      stopped = true;
      cancelPause();
    },

    /**
     * Who is signed in now, with their token once the phone may use it. An
     * account this phone knows nothing of is spoken for only after the
     * server's answer, or its failure.
     */
    bind: (nextAccountId: string | null, nextToken: string | null) => {
      if (nextAccountId === accountId && nextToken === token) {
        return;
      }
      accountId = nextAccountId;
      token = nextToken;
      if (nextAccountId !== null && nextToken !== null) {
        signedOutIds.delete(nextAccountId);
      }
      if (!available) {
        spokenFor = nextAccountId;
        return;
      }
      if (known) {
        // The last account may have signed out, and its replay is not this one's.
        learn(consent);
      }
      if (
        nextAccountId === null ||
        !known ||
        !consent.device ||
        accountConsentOf(consent, nextAccountId) !== undefined
      ) {
        speakFor(nextAccountId);
      }
      // Without a session of its own, the others' choices are still sent.
      syncNow();
    },

    /** Turns diagnostics on or off, for this phone and the account in use. */
    setEnabled: (enabled: boolean): Promise<boolean> => {
      if (!available) {
        return Promise.resolve(false);
      }
      consent = withChoice(consent, enabled, accountId);
      // Turning diagnostics on again never brings replay back with them.
      sessionReplay = enabled && sessionReplay;
      return chosen(saveProblemFor(enabled));
    },

    /** Asks for masked session replay, or no longer; nothing while diagnostics are off. */
    setSessionReplayEnabled: (enabled: boolean): Promise<boolean> => {
      if (!available || !consentAllows(consent, accountId)) {
        return Promise.resolve(false);
      }
      sessionReplay = enabled;
      replayAccountId = accountId;
      return chosen(replaySaveProblem);
    },

    /** Saves the last choice again, after `telemetrySaveProblem`. */
    retrySave: (): Promise<boolean> => save(),

    /**
     * The account signed out of this phone: what the server has of its
     * choice is forgotten here, since it may change there unheard. While it
     * is still bound, or its choice still on its way to the server, that
     * waits for `bind` or the server's answer.
     */
    signedOut: (id: string) => {
      signedOutIds.add(id);
      if (known) {
        learn(consent);
      }
    },
  };
};

export type DiagnosticsController = ReturnType<typeof createDiagnosticsController>;
