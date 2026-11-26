import type { AuthUser } from "@zeke/shared";
import { Buffer } from "node:buffer";
import { Effect, Schema, Semaphore } from "effect";

/**
 * FIRST-DAYS CHECK (check 10: two accounts at once).
 *
 * Keeps one Better Auth session token per signed-in account, keyed by user
 * id, in one JSON file owned by the main process. Each token is encrypted
 * before it is written; names and emails are stored as plain text so the
 * account list can be shown without decrypting anything.
 *
 * The store never touches Electron or the disk itself. `AccountStoreIo`
 * gives it the file and encryption functions: `electronAccountStoreIo.ts`
 * passes `fs` and `safeStorage`, and the tests pass in-memory fakes.
 */

/** File and encryption functions the store needs. */
export interface AccountStoreIo {
  /** The file's contents, or `undefined` when the file does not exist yet. */
  readonly readFile: () => Promise<string | undefined>;
  readonly writeFile: (contents: string) => Promise<void>;
  /** Throws when encryption is unavailable; the store then saves nothing. */
  readonly encrypt: (plainText: string) => Uint8Array;
  readonly decrypt: (cipherText: Uint8Array) => string;
}

/** What the window may see about an account. Never a token. */
export interface AccountSummary {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
}

const StoredAccount = Schema.Struct({
  userId: Schema.String,
  email: Schema.String,
  name: Schema.String,
  /** The session token, encrypted, then base64. */
  encryptedToken: Schema.String,
});

type StoredAccount = typeof StoredAccount.Type;

const AccountsFile = Schema.Struct({
  version: Schema.Literal(1),
  accounts: Schema.Array(StoredAccount),
});

type AccountsFile = typeof AccountsFile.Type;

const AccountsFileJson = Schema.fromJsonString(AccountsFile);
const decodeAccountsFile = Schema.decodeUnknownEffect(AccountsFileJson);
const encodeAccountsFile = Schema.encodeEffect(AccountsFileJson);

const emptyFile: AccountsFile = { version: 1, accounts: [] };

/** Reading, writing, encrypting or decrypting the accounts file failed. */
export class AccountStoreError extends Schema.TaggedError<AccountStoreError>()(
  "AccountStoreError",
  {
    operation: Schema.Literals(["read", "decode", "encode", "write", "encrypt", "decrypt"]),
    cause: Schema.Defect(),
  },
) {}

/** No signed-in account has this user id. */
export class AccountNotFound extends Schema.TaggedError<AccountNotFound>()("AccountNotFound", {
  userId: Schema.String,
}) {}

const toSummary = (account: StoredAccount): AccountSummary => ({
  userId: account.userId,
  email: account.email,
  name: account.name,
});

export const makeAccountStore = Effect.fnUntraced(function* (io: AccountStoreIo) {
  // Every change reads the file, edits it and writes it back. One permit
  // keeps two changes (say, two sign-ins finishing together) from writing
  // over each other.
  const lock = yield* Semaphore.make(1);

  const readAccounts = Effect.gen(function* () {
    const contents = yield* Effect.tryPromise({
      try: () => io.readFile(),
      catch: (cause) => new AccountStoreError({ operation: "read", cause }),
    });
    if (contents === undefined) return emptyFile;
    return yield* decodeAccountsFile(contents).pipe(
      Effect.mapError((cause) => new AccountStoreError({ operation: "decode", cause })),
    );
  });

  const writeAccounts = Effect.fnUntraced(function* (file: AccountsFile) {
    const contents = yield* encodeAccountsFile(file).pipe(
      Effect.mapError((cause) => new AccountStoreError({ operation: "encode", cause })),
    );
    yield* Effect.tryPromise({
      try: () => io.writeFile(contents),
      catch: (cause) => new AccountStoreError({ operation: "write", cause }),
    });
  });

  const encryptToken = (token: string) =>
    Effect.try({
      try: () => Buffer.from(io.encrypt(token)).toString("base64"),
      catch: (cause) => new AccountStoreError({ operation: "encrypt", cause }),
    });

  const decryptToken = (encryptedToken: string) =>
    Effect.try({
      try: () => io.decrypt(Buffer.from(encryptedToken, "base64")),
      catch: (cause) => new AccountStoreError({ operation: "decrypt", cause }),
    });

  /** Every signed-in account, in the order they were added. */
  const list = readAccounts.pipe(Effect.map((file) => file.accounts.map(toSummary)));

  /**
   * Save an account's session token. A new user id adds an account; a user
   * id that is already here (the same person signing in again) replaces
   * that account's token, and the old token is returned so the caller can
   * sign that session out on the server.
   */
  const save = Effect.fnUntraced(
    function* (user: AuthUser, token: string) {
      const encryptedToken = yield* encryptToken(token);
      const file = yield* readAccounts;
      const previous = file.accounts.find((account) => account.userId === user.id);
      const account: StoredAccount = {
        userId: user.id,
        email: user.email,
        name: user.name,
        encryptedToken,
      };
      const accounts =
        previous === undefined
          ? [...file.accounts, account]
          : file.accounts.map((existing) => (existing.userId === user.id ? account : existing));
      yield* writeAccounts({ ...file, accounts });
      return {
        account: toSummary(account),
        previousToken:
          previous === undefined ? undefined : yield* decryptToken(previous.encryptedToken),
      };
    },
    (change) => lock.withPermit(change),
  );

  /** The decrypted session token of one account. */
  const getToken = Effect.fnUntraced(function* (userId: string) {
    const file = yield* readAccounts;
    const account = file.accounts.find((stored) => stored.userId === userId);
    if (account === undefined) return yield* new AccountNotFound({ userId });
    return yield* decryptToken(account.encryptedToken);
  });

  /** Forget one account. The others stay as they are. */
  const remove = Effect.fnUntraced(
    function* (userId: string) {
      const file = yield* readAccounts;
      const accounts = file.accounts.filter((account) => account.userId !== userId);
      if (accounts.length === file.accounts.length) return yield* new AccountNotFound({ userId });
      return yield* writeAccounts({ ...file, accounts });
    },
    (change) => lock.withPermit(change),
  );

  return { list, save, getToken, remove };
});

export type AccountStore = Effect.Success<ReturnType<typeof makeAccountStore>>;
