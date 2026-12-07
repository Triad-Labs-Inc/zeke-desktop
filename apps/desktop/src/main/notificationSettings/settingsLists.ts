import type {
  NotificationSettingsStatus,
  NotificationSettingsView,
  SaveNotificationSettingsRequest,
} from "@zeke/shared";
import {
  defaultNotificationSettings,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";

/**
 * The rules of the accounts' notification settings, as pure functions over
 * {@link SettingsState}. `NotificationSettings.ts` holds the state, runs
 * these, and makes the calls they ask for. Everything is kept in memory
 * only: the server holds the settings, per account, for all its computers.
 *
 * Per account confirmed this run (`Accounts.liveSessions`, so one being
 * checked again keeps its settings), the state holds what the server is
 * known to hold, the save out, and the newest choice waiting behind it.
 *
 * - Until the first load answers, and while it fails, the window shows
 *   the defaults (`defaultNotificationSettings`), but nothing notifies
 *   ({@link settingsOf}): the defaults could notify for what the person
 *   turned off. A load that fails after one that answered keeps what that
 *   one said: it is still the latest the server is known to hold.
 * - The window may save only once the settings were loaded
 *   ({@link startSave}): a save sends the whole settings, which would
 *   overwrite what the server holds with defaults it never had.
 * - One save is out at a time, and the window never waits for it: a
 *   choice made meanwhile (the arrow keys walking the radio group) waits
 *   behind it, the newest replacing an older one, and goes when the save
 *   out answers ({@link finishSave}), as a channel's own setting does
 *   (`pendingNotifies` in `Unread.ts`). The newest choice shows at once
 *   throughout, so an older save's answer never puts an older value back
 *   on screen. A failure puts back what the server holds, drops the
 *   choice waiting, and says so in a notice.
 * - Loads are numbered: only the latest counts, and a save starts a new
 *   number, so a load sent before the save cannot bring back the older
 *   settings after it.
 * - An account that leaves (signed out, removed) takes its settings with
 *   it; one signed in again with another token starts afresh, as an
 *   account that answers for someone else must not keep another's.
 */

/** One account's settings. */
export interface AccountSettings {
  /** The token this entry belongs to: another one starts afresh. */
  readonly token: string;
  readonly status: NotificationSettingsStatus;
  /** What the server is known to hold: the defaults until it answered. */
  readonly held: NotificationSettingsValues;
  /** The save out, by its number, waiting for its answer. */
  readonly inFlight:
    { readonly number: number; readonly values: NotificationSettingsValues } | undefined;
  /** The newest choice made while a save was out, sent once it answers. */
  readonly waiting: NotificationSettingsValues | undefined;
  readonly notice: string | null;
  /** The number of the latest load or save; an answer under another number is dropped. */
  readonly latest: number;
  /** Whether a load should be sent once the account has a `signed-in` token. */
  readonly needsLoad: boolean;
}

export interface SettingsState {
  /** By account id. */
  readonly accounts: ReadonlyMap<string, AccountSettings>;
  /** The last number given to a load or a save. */
  readonly lastNumber: number;
}

export const emptySettings: SettingsState = { accounts: new Map(), lastNumber: 0 };

/** What people read when saving goes wrong. No ids, codes or jargon. */
export const settingsNotices = {
  notSaved: "Zeke could not save your notification settings. Try again.",
  signInAgain: "This account needs you to sign in again before its settings can change.",
} as const;

/** One account's confirmed session, as `Accounts.liveSessions` gives it. */
export interface ConfirmedSession {
  readonly accountId: string;
  readonly token: string;
}

/**
 * Follows the confirmed accounts: an account that is no longer one is
 * dropped, a new one, or one with another token, starts with the
 * defaults and needs a load.
 */
export const followSessions = (
  state: SettingsState,
  sessions: ReadonlyArray<ConfirmedSession>,
): SettingsState => {
  const accounts = new Map<string, AccountSettings>();
  for (const session of sessions) {
    const known = state.accounts.get(session.accountId);
    accounts.set(
      session.accountId,
      known !== undefined && known.token === session.token
        ? known
        : {
            token: session.token,
            status: "loading",
            held: defaultNotificationSettings,
            inFlight: undefined,
            waiting: undefined,
            notice: null,
            latest: 0,
            needsLoad: true,
          },
    );
  }
  return { ...state, accounts };
};

/** `state` with account `accountId` changed by `update`, if it is known. */
const updateAccount = (
  state: SettingsState,
  accountId: string,
  update: (account: AccountSettings) => AccountSettings,
): SettingsState => {
  const account = state.accounts.get(accountId);
  return account === undefined
    ? state
    : { ...state, accounts: new Map(state.accounts).set(accountId, update(account)) };
};

/**
 * Account `accountId` needs a load: the room said the settings changed, a
 * check passed, or the person asked to try again. One whose last load
 * failed shows as loading again meanwhile.
 */
export const withLoadWanted = (state: SettingsState, accountId: string): SettingsState =>
  updateAccount(state, accountId, (account) => ({
    ...account,
    needsLoad: true,
    status: account.status === "unreachable" ? "loading" : account.status,
  }));

/**
 * Starts a load of `accountId`'s settings, when it needs one and a save is
 * not out (the save's answer is newer): answers its number, or `undefined`.
 */
export const startLoad = (
  state: SettingsState,
  accountId: string,
): readonly [number | undefined, SettingsState] => {
  const account = state.accounts.get(accountId);
  if (account === undefined || !account.needsLoad || account.inFlight !== undefined) {
    return [undefined, state];
  }
  const number = state.lastNumber + 1;
  return [
    number,
    {
      lastNumber: number,
      accounts: new Map(state.accounts).set(accountId, {
        ...account,
        latest: number,
        needsLoad: false,
      }),
    },
  ];
};

/** A load answered, with the settings, or `undefined` when it failed. */
export const finishLoad = (
  state: SettingsState,
  accountId: string,
  number: number,
  answer: NotificationSettingsValues | undefined,
): SettingsState =>
  updateAccount(state, accountId, (account) => {
    if (account.latest !== number) {
      return account;
    }
    if (answer === undefined) {
      return account.status === "loaded" ? account : { ...account, status: "unreachable" };
    }
    return { ...account, status: "loaded", held: answer };
  });

/** What a save step asks the caller to send next: `values` under `number`, or nothing. */
export type SaveToSend =
  { readonly number: number; readonly values: NotificationSettingsValues } | undefined;

/** `account` with `values` sent as a new save, numbered after `state`'s last. */
const sending = (
  state: SettingsState,
  accountId: string,
  account: AccountSettings,
  values: NotificationSettingsValues,
): readonly [SaveToSend, SettingsState] => {
  const number = state.lastNumber + 1;
  return [
    { number, values },
    {
      lastNumber: number,
      accounts: new Map(state.accounts).set(accountId, {
        ...account,
        inFlight: { number, values },
        waiting: undefined,
        latest: number,
      }),
    },
  ];
};

/**
 * The person chose `values` for `accountId`: only once its settings were
 * loaded. With no save out, answers the save to send; with one out, the
 * choice waits behind it (replacing an older one) and nothing is sent now.
 */
export const startSave = (
  state: SettingsState,
  accountId: string,
  values: NotificationSettingsValues,
): readonly [SaveToSend, SettingsState] => {
  const account = state.accounts.get(accountId);
  if (account === undefined || account.status !== "loaded") {
    return [undefined, state];
  }
  const cleared = { ...account, notice: null };
  if (account.inFlight !== undefined) {
    return [
      undefined,
      {
        ...state,
        accounts: new Map(state.accounts).set(accountId, { ...cleared, waiting: values }),
      },
    ];
  }
  return sending(state, accountId, cleared, values);
};

/**
 * The save numbered `number` answered, with what the server saved, or
 * with the notice to show when it failed. After a success, answers the
 * choice that waited behind it, to send next.
 */
export const finishSave = (
  state: SettingsState,
  accountId: string,
  number: number,
  outcome:
    | { readonly kind: "saved"; readonly values: NotificationSettingsValues }
    | { readonly kind: "failed"; readonly notice: string },
): readonly [SaveToSend, SettingsState] => {
  const account = state.accounts.get(accountId);
  if (account?.inFlight?.number !== number) {
    return [undefined, state];
  }
  if (outcome.kind === "failed") {
    const failed = { ...account, inFlight: undefined, waiting: undefined, notice: outcome.notice };
    return [undefined, { ...state, accounts: new Map(state.accounts).set(accountId, failed) }];
  }
  const saved = { ...account, inFlight: undefined, held: outcome.values };
  if (account.waiting !== undefined) {
    return sending(state, accountId, saved, account.waiting);
  }
  return [
    undefined,
    {
      ...state,
      accounts: new Map(state.accounts).set(accountId, { ...saved, waiting: undefined }),
    },
  ];
};

/** What `account` shows: the newest choice not yet saved, else what the server holds. */
const shownOf = (account: AccountSettings) =>
  account.waiting ?? account.inFlight?.values ?? account.held;

/** A save could not even be sent (no `signed-in` token): only the notice says so. */
export const withSaveRefused = (
  state: SettingsState,
  accountId: string,
  notice: string,
): SettingsState => updateAccount(state, accountId, (account) => ({ ...account, notice }));

/**
 * The settings that decide `accountId`'s notifications: a save waiting for
 * its answer (the person's choice applies at once), else what the server
 * holds; `undefined` until the first load answered (or for an account not
 * known), when nothing notifies: the defaults could notify for what the
 * person turned off.
 */
export const settingsOf = (
  state: SettingsState,
  accountId: string,
): NotificationSettingsValues | undefined => {
  const account = state.accounts.get(accountId);
  return account === undefined || account.status !== "loaded" ? undefined : shownOf(account);
};

/** The view the window gets. */
export const settingsForView = (state: SettingsState): NotificationSettingsView => ({
  _tag: "NotificationSettingsView",
  accounts: [...state.accounts].map(([accountId, account]) => ({
    accountId,
    status: account.status,
    ...shownOf(account),
    saving: account.inFlight !== undefined,
    notice: account.notice,
  })),
});

/**
 * The settings that came after the first servers: one from before a field
 * answers none of it (`NotificationSettings` in `@zeke/shared`).
 */
export const laterFields = ["notifyReactions", "pausedUntil"] as const;

export type LaterField = (typeof laterFields)[number];

/** The later fields a server's `answer` says nothing of. */
export const unansweredFieldsOf = (
  answer: Partial<Pick<NotificationSettingsValues, LaterField>>,
): ReadonlySet<LaterField> => new Set(laterFields.filter((field) => answer[field] === undefined));

/**
 * The body of a save of `values`. A later field the server's last answer
 * said nothing of (`unanswered`: a server from before it, or an isolate of
 * one during a deploy) shows its default (reactions on, not paused),
 * which is no choice of the person's: it is left out (the server keeps
 * what it stores) unless the person changed it, so a save of another
 * setting never writes the default over what is stored.
 */
export const saveRequestOf = (
  values: NotificationSettingsValues,
  unanswered: ReadonlySet<LaterField>,
): SaveNotificationSettingsRequest => {
  const request: Partial<NotificationSettingsValues> &
    Omit<NotificationSettingsValues, LaterField> = { ...values };
  for (const field of laterFields) {
    if (unanswered.has(field) && values[field] === defaultNotificationSettings[field]) {
      delete request[field];
    }
  }
  return request;
};
