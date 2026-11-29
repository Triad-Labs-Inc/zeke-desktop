import {
  NotSignedIn,
  type NotificationSettings as ServerNotificationSettings,
  type NotificationSettingsView,
} from "@zeke/shared";
import type { NotificationSettingsValues } from "@zeke/shared/notifySettings";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { makeCoalesced } from "../coalesced.ts";
import { ServerApi } from "../ServerApi.ts";
import {
  emptySettings,
  finishLoad,
  finishSave,
  followSessions,
  type SettingsState,
  settingsForView,
  settingsNotices,
  settingsOf,
  startLoad,
  startSave,
  withLoadWanted,
  withSaveRefused,
} from "./settingsLists.ts";

/**
 * Each confirmed account's notification settings: what to notify about,
 * whether a notification shows the message, and whether it plays a sound,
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

const valuesOf = (answer: ServerNotificationSettings): NotificationSettingsValues => ({
  notifyAbout: answer.notifyAbout,
  showMessage: answer.showMessage,
  playSound: answer.playSound,
});

const makeNotificationSettings = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const listener = yield* NotificationSettingsListener;
  // Loads and saves run in the layer's scope.
  const scope = yield* Effect.scope;
  const coalesced = yield* makeCoalesced(scope);

  const state = yield* Ref.make<SettingsState>(emptySettings);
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

  const save = (accountId: string, values: NotificationSettingsValues) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        yield* update((current) =>
          withSaveRefused(current, accountId, settingsNotices.signInAgain),
        );
        return;
      }
      const number = yield* Ref.modify(state, (current) => startSave(current, accountId, values));
      if (number === undefined) {
        yield* Effect.logWarning(
          "The window saved notification settings that cannot be saved now; nothing was done.",
        );
        return;
      }
      // In the background: the window shows the save at once, and its answer when it comes.
      yield* Effect.forkIn(
        Effect.gen(function* () {
          const answer = yield* server.saveNotificationSettings(token, values).pipe(Effect.result);
          if (Result.isFailure(answer)) {
            yield* Effect.logWarning(
              `Saving the notification settings failed: ${describeFailure(answer.failure)}`,
            );
            if (answer.failure instanceof NotSignedIn) {
              yield* checkAccountsLater;
            }
            yield* update((current) =>
              finishSave(current, accountId, number, {
                kind: "failed",
                notice:
                  answer.failure instanceof NotSignedIn
                    ? settingsNotices.signInAgain
                    : settingsNotices.notSaved,
              }),
            );
          } else {
            yield* update((current) =>
              finishSave(current, accountId, number, {
                kind: "saved",
                values: valuesOf(answer.success),
              }),
            );
          }
          // A notice that came while the save was out waits for it.
          yield* loadIfNeeded(accountId);
        }),
        scope,
      );
    });

  yield* accounts.follow(Effect.forkIn(accountsChanged, scope).pipe(Effect.asVoid));
  yield* accountsChanged;

  return NotificationSettings.of({
    view,
    settingsOf: (accountId) =>
      Ref.get(state).pipe(Effect.map((current) => settingsOf(current, accountId))),
    reload,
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
     * For the window: saves the account's settings, whole. Shown at once;
     * a failure puts back what the server holds, with the account's notice.
     * Nothing happens before the settings were loaded, or while a save is
     * out (see `startSave`).
     */
    save(accountId: string, values: NotificationSettingsValues): Effect.Effect<void>;
  }
>()("@zeke/desktop/NotificationSettings") {
  static readonly layer = Layer.effect(NotificationSettings, makeNotificationSettings);
}
