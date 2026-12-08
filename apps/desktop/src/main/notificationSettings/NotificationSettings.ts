import {
  NotSignedIn,
  type NotificationSettings as ServerNotificationSettings,
  type NotificationSettingsView,
} from "@zeke/shared";
import {
  defaultNotificationSettings,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { makeCoalesced } from "../coalesced.ts";
import { ServerApi } from "../ServerApi.ts";
import {
  emptySettings,
  finishLoad,
  finishSave,
  type SaveToSend,
  followSessions,
  type LaterField,
  saveRequestOf,
  type SettingsState,
  settingsForView,
  settingsNotices,
  settingsOf,
  startLoad,
  startSave,
  unansweredFieldsOf,
  withLoadWanted,
  withSaveRefused,
} from "./settingsLists.ts";

/**
 * Each confirmed account's notification settings: what to notify about,
 * whether a notification shows the message, whether it plays a sound,
 * whether someone else's reaction to the person's message notifies them,
 * and until when notifications are paused,
 * one for all the account's workspaces on all its computers. The rules,
 * and why, are at the top of `settingsLists.ts`; this file holds the state,
 * in memory only, and makes the calls.
 *
 * It follows the accounts (`Accounts.follow`) and loads an account's
 * settings once the server confirmed it, again when `Live` says the room
 * reported a change (`reload`, the `NotificationSettingsChanged` notice,
 * or after each live open and passed check, since a notice can be lost),
 * and after the person saves. `Notifications` reads them (`settingsOf`);
 * the window shows and saves them.
 *
 * Every call carries the account's `signed-in` token, and nothing else: a
 * load waits while the account is checked again, and a save then says to
 * sign in again. A 401 asks `Accounts` to check the account. Loads of one
 * account run one at a time (`makeCoalesced`).
 *
 * Nothing here logs a token, an id or a setting: every log line is a fixed
 * sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class NotificationSettingsListener extends Context.Service<
  NotificationSettingsListener,
  { changed(view: NotificationSettingsView): Effect.Effect<void> }
>()("@zeke/desktop/NotificationSettingsListener") {}

/**
 * The server's answer as the settings; one from before reactions to my
 * messages or pauses says none: shown as its default (on, not paused),
 * and never saved unless the person changes it (`saveRequestOf`).
 */
const valuesOf = (answer: ServerNotificationSettings): NotificationSettingsValues => ({
  notifyAbout: answer.notifyAbout,
  showMessage: answer.showMessage,
  playSound: answer.playSound,
  notifyReactions: answer.notifyReactions ?? defaultNotificationSettings.notifyReactions,
  pausedUntil: answer.pausedUntil ?? defaultNotificationSettings.pausedUntil,
});

const makeNotificationSettings = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const listener = yield* NotificationSettingsListener;
  // Loads and saves run in the layer's scope.
  const scope = yield* Effect.scope;
  const coalesced = yield* makeCoalesced(scope);

  const state = yield* Ref.make<SettingsState>(emptySettings);
  // Each account's later fields its server's last answer said nothing of
  // (see `saveRequestOf`); none before the first answer.
  const unanswered = new Map<string, ReadonlySet<LaterField>>();
  const noteFieldsOf = (accountId: string, answer: ServerNotificationSettings) => {
    unanswered.set(accountId, unansweredFieldsOf(answer));
  };
  // Changes are told one at a time, so the window never gets an older view last.
  const publishLock = yield* Semaphore.make(1);
  const lastPublished = yield* Ref.make("");

  const view = Ref.get(state).pipe(Effect.map(settingsForView));

  const publish = Effect.gen(function* () {
    const current = yield* view;
    const text = JSON.stringify(current);
    const changed = yield* Ref.modify(lastPublished, (last) => [last !== text, text] as const);
    if (changed) {
      yield* listener.changed(current);
    }
  }).pipe(Semaphore.withPermit(publishLock));

  const update = (change: (current: SettingsState) => SettingsState) =>
    Ref.update(state, change).pipe(Effect.andThen(publish));

  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  /** The account's `signed-in` token, if it has one. */
  const tokenOf = (accountId: string) =>
    Effect.map(
      accounts.signedInSessions,
      (sessions) => sessions.find((session) => session.accountId === accountId)?.token,
    );

  /** Loads `accountId`'s settings when it needs it and has a `signed-in` token. */
  const loadIfNeeded = (accountId: string): Effect.Effect<void> =>
    coalesced(
      `settings ${accountId}`,
      Effect.gen(function* () {
        const token = yield* tokenOf(accountId);
        if (token === undefined) {
          // Loaded once the account is signed in again (`accountsChanged`).
          return;
        }
        const number = yield* Ref.modify(state, (current) => startLoad(current, accountId));
        if (number === undefined) {
          return;
        }
        const answer = yield* server.notificationSettings(token).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(
            `Loading the notification settings failed: ${describeFailure(answer.failure)}`,
          );
          if (answer.failure instanceof NotSignedIn) {
            yield* checkAccountsLater;
          }
          yield* update((current) => finishLoad(current, accountId, number, undefined));
          return;
        }
        noteFieldsOf(accountId, answer.success);
        yield* update((current) =>
          finishLoad(current, accountId, number, valuesOf(answer.success)),
        );
      }),
    );

  /** Follows the confirmed accounts, and loads what a newly confirmed one needs. */
  const accountsChanged = Effect.gen(function* () {
    const sessions = yield* accounts.liveSessions;
    yield* update((current) => followSessions(current, sessions));
    for (const accountId of (yield* Ref.get(state)).accounts.keys()) {
      yield* loadIfNeeded(accountId);
    }
  });

  const reload = (accountId: string) =>
    Effect.gen(function* () {
      yield* update((current) => withLoadWanted(current, accountId));
      yield* loadIfNeeded(accountId);
    });

  const tryAgain = (accountId: string) =>
    Effect.gen(function* () {
      if (!(yield* Ref.get(state)).accounts.has(accountId)) {
        // Not confirmed by the server yet (it could not be reached): only
        // the accounts the server has not confirmed are checked again, so
        // a confirmed one never blinks to `checking`; its settings load
        // once it is confirmed (`accountsChanged`).
        yield* Effect.forkIn(accounts.checkUnreachableAccounts, scope);
        return;
      }
      yield* reload(accountId);
    });

  /**
   * Sends the save `next` for `accountId`, then each choice that waited
   * behind it (`finishSave` answers it), one at a time.
   */
  const sendSaves = (accountId: string, token: string, first: SaveToSend) =>
    Effect.gen(function* () {
      let next = first;
      while (next !== undefined) {
        const { number, values } = next;
        const answer = yield* server
          .saveNotificationSettings(
            token,
            saveRequestOf(values, unanswered.get(accountId) ?? new Set()),
          )
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          noteFieldsOf(accountId, answer.success);
        }
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(
            `Saving the notification settings failed: ${describeFailure(answer.failure)}`,
          );
          if (answer.failure instanceof NotSignedIn) {
            yield* checkAccountsLater;
          }
        }
        next = yield* Ref.modify(state, (current) =>
          finishSave(
            current,
            accountId,
            number,
            Result.isFailure(answer)
              ? {
                  kind: "failed",
                  notice:
                    answer.failure instanceof NotSignedIn
                      ? settingsNotices.signInAgain
                      : settingsNotices.notSaved,
                }
              : { kind: "saved", values: valuesOf(answer.success) },
          ),
        );
        yield* publish;
      }
      // A notice that came while the saves were out waits for them.
      yield* loadIfNeeded(accountId);
    });

  const save = (accountId: string, values: NotificationSettingsValues) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        yield* update((current) =>
          withSaveRefused(current, accountId, settingsNotices.signInAgain),
        );
        return;
      }
      const first = yield* Ref.modify(state, (current) => startSave(current, accountId, values));
      yield* publish;
      if (first !== undefined) {
        // In the background: the window shows the choice at once, and is
        // never held up; a choice made meanwhile waits behind this save.
        yield* Effect.forkIn(sendSaves(accountId, token, first), scope);
      }
    });

  yield* accounts.follow(Effect.forkIn(accountsChanged, scope).pipe(Effect.asVoid));
  yield* accountsChanged;

  return NotificationSettings.of({
    view,
    settingsOf: (accountId) =>
      Ref.get(state).pipe(Effect.map((current) => settingsOf(current, accountId))),
    reload,
    tryAgain,
    save,
  });
});

export class NotificationSettings extends Context.Service<
  NotificationSettings,
  {
    readonly view: Effect.Effect<NotificationSettingsView>;
    /**
     * For `Notifications`: the settings that decide `accountId`'s
     * notifications now, or `undefined` before the first load answered
     * (see `settingsOf` in `settingsLists.ts`).
     */
    settingsOf(accountId: string): Effect.Effect<NotificationSettingsValues | undefined>;
    /**
     * For `Live`: the room said the account's settings changed, or a live
     * connection opened or passed a check: load them again. Returns at once.
     */
    reload(accountId: string): Effect.Effect<void>;
    /**
     * For the window's Try again: loads them again, or, for an account the
     * server has not confirmed yet (it could not be reached), checks the
     * unconfirmed accounts again first (`Accounts.checkUnreachableAccounts`).
     * Returns at once.
     */
    tryAgain(accountId: string): Effect.Effect<void>;
    /**
     * For the window: saves the account's settings, whole. Shown at once;
     * a failure puts back what the server holds, with the account's notice.
     * Nothing happens before the settings were loaded; a choice made while
     * a save is out waits behind it, the newest only (see `startSave`).
     */
    save(accountId: string, values: NotificationSettingsValues): Effect.Effect<void>;
  }
>()("@zeke/desktop/NotificationSettings") {
  static readonly layer = Layer.effect(NotificationSettings, makeNotificationSettings);
}
