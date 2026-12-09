import { accountIdPattern, isRecord } from "./wire.ts";

/**
 * The phone's signed-in Google accounts, kept only in the iOS Keychain
 * through `expo-secure-store` (`platform/expoSecureStorage.ts`), never in
 * SQLite or AsyncStorage.
 *
 * As on desktop, several accounts can be added and one is active at a time.
 * Two kinds of entry:
 *
 * - `zeke.accounts`: the profiles (id, name, email) and which one is active.
 *   No token is in it.
 * - `zeke.session.<account id>`: that account's bearer session token, alone.
 *
 * An account whose token is gone (signed out elsewhere, or a 401) keeps its
 * profile, so it can be shown as "Sign in again". Nothing here logs a token.
 */

/** The three Keychain calls the store needs; tests pass a `Map`. */
export interface SecureStorage {
  readonly getItem: (key: string) => Promise<string | null>;
  readonly setItem: (key: string, value: string) => Promise<void>;
  readonly deleteItem: (key: string) => Promise<void>;
}

export interface AccountProfile {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  /** When this phone first signed the account in, in epoch milliseconds. */
  readonly addedAt: number;
}

export interface AuthSnapshot {
  readonly accounts: ReadonlyArray<AccountProfile>;
  readonly activeAccountId: string | null;
}

export interface ActiveSession {
  readonly account: AccountProfile;
  readonly token: string;
}

export const accountsKey = "zeke.accounts";

/** The Keychain key of an account's token. Keys may hold only `[A-Za-z0-9._-]`, as account ids do. */
export const sessionKeyOf = (accountId: string) => `zeke.session.${accountId}`;

const isAccountId = (value: unknown): value is string =>
  typeof value === "string" && accountIdPattern.test(value);

const readProfile = (value: unknown): AccountProfile | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, email, addedAt } = value;
  if (!isAccountId(id) || typeof name !== "string" || typeof email !== "string") {
    return undefined;
  }
  return { id, name, email, addedAt: typeof addedAt === "number" ? addedAt : 0 };
};

const emptySnapshot: AuthSnapshot = { accounts: [], activeAccountId: null };

/**
 * The snapshot in the stored text. Text that cannot be read counts as no
 * accounts: the tokens it pointed at stay unreachable rather than guessed.
 */
const parseSnapshot = (text: string | null): AuthSnapshot => {
  if (text === null) {
    return emptySnapshot;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return emptySnapshot;
  }
  if (!isRecord(value) || value["version"] !== 1 || !Array.isArray(value["accounts"])) {
    return emptySnapshot;
  }
  const accounts: Array<AccountProfile> = [];
  for (const item of value["accounts"]) {
    const profile = readProfile(item);
    if (profile !== undefined && !accounts.some((account) => account.id === profile.id)) {
      accounts.push(profile);
    }
  }
  const active = value["activeAccountId"];
  const activeAccountId =
    isAccountId(active) && accounts.some((account) => account.id === active) ? active : null;
  return { accounts, activeAccountId };
};

export interface NewAccountSession {
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
  readonly token: string;
}

export const createAuthStore = (storage: SecureStorage, now: () => number = Date.now) => {
  const readSnapshot = async () => parseSnapshot(await storage.getItem(accountsKey));

  const writeSnapshot = async (snapshot: AuthSnapshot) => {
    await storage.setItem(
      accountsKey,
      JSON.stringify({
        version: 1,
        activeAccountId: snapshot.activeAccountId,
        accounts: snapshot.accounts,
      }),
    );
    return snapshot;
  };

  const tokenOf = async (accountId: string) => {
    const token = await storage.getItem(sessionKeyOf(accountId));
    return token === null || token === "" ? null : token;
  };

  /** The first other account that still has a token, to make active after one leaves. */
  const nextSignedIn = async (snapshot: AuthSnapshot, leaving: string) => {
    for (const account of snapshot.accounts) {
      if (account.id !== leaving && (await tokenOf(account.id)) !== null) {
        return account.id;
      }
    }
    return null;
  };

  return {
    load: readSnapshot,

    /** Whether `accountId` has a token on this phone. */
    hasSession: async (accountId: string) => (await tokenOf(accountId)) !== null,

    /**
     * Keeps a new session: the token in its own entry, the profile added or
     * updated, and the account made active.
     */
    saveAccountSession: async ({ user, token }: NewAccountSession): Promise<AuthSnapshot> => {
      if (!isAccountId(user.id)) {
        throw new Error("The server answered an account id the app cannot keep.");
      }
      if (token === "") {
        throw new Error("The server answered an empty session.");
      }
      const snapshot = await readSnapshot();
      const existing = snapshot.accounts.find((account) => account.id === user.id);
      const profile: AccountProfile = {
        id: user.id,
        name: user.name,
        email: user.email,
        addedAt: existing?.addedAt ?? now(),
      };
      await storage.setItem(sessionKeyOf(user.id), token);
      return writeSnapshot({
        accounts: existing
          ? snapshot.accounts.map((account) => (account.id === user.id ? profile : account))
          : [...snapshot.accounts, profile],
        activeAccountId: user.id,
      });
    },

    /** Makes a known account active. An unknown id leaves everything as it was. */
    setActiveAccount: async (accountId: string): Promise<AuthSnapshot> => {
      const snapshot = await readSnapshot();
      if (!snapshot.accounts.some((account) => account.id === accountId)) {
        return snapshot;
      }
      return writeSnapshot({ ...snapshot, activeAccountId: accountId });
    },

    /** Forgets an account and its token; another signed-in account becomes active if it was. */
    removeAccount: async (accountId: string): Promise<AuthSnapshot> => {
      const snapshot = await readSnapshot();
      const accounts = snapshot.accounts.filter((account) => account.id !== accountId);
      const activeAccountId =
        snapshot.activeAccountId === accountId
          ? await nextSignedIn({ ...snapshot, accounts }, accountId)
          : snapshot.activeAccountId;
      // Write the updated index before deleting the token so a failed delete
      // can never restore the removed account on the next launch.
      const updated = await writeSnapshot({ accounts, activeAccountId });
      await storage.deleteItem(sessionKeyOf(accountId));
      return updated;
    },

    /** Forgets an account's token but keeps its profile, after a 401 for example. */
    clearSessionToken: async (accountId: string): Promise<void> => {
      await storage.deleteItem(sessionKeyOf(accountId));
    },

    /** The active account and its token, or `null` when none is signed in. */
    getActiveSession: async (): Promise<ActiveSession | null> => {
      const snapshot = await readSnapshot();
      const account = snapshot.accounts.find(({ id }) => id === snapshot.activeAccountId);
      if (account === undefined) {
        return null;
      }
      const token = await tokenOf(account.id);
      return token === null ? null : { account, token };
    },
  };
};

export type AuthStore = ReturnType<typeof createAuthStore>;
