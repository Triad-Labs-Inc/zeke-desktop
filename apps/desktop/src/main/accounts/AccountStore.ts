import { AccountId } from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";

/**
 * The accounts signed in on this computer, with one session token each
 * (AGENTS.md design decision 4). Tokens live in this main-process service
 * and in one file under the app's user-data folder, each encrypted with the
 * operating system's keychain. Names and emails are stored as plain text,
 * so the list can be shown without decrypting anything.
 *
 * The store never touches Electron or the disk itself: `TokenCipher` and
 * `AccountFile` do, so tests run it with an in-memory file and a test
 * cipher. `electronServices.ts` has the real ones.
 *
 * Without real encryption (see `isKeychainEncryption`), tokens stay in
 * memory for this run only: the store neither reads nor writes the file, so
 * a file from a run that had a keychain is left as it was. The same holds
 * when the file exists but cannot be read or set aside. Either way
 * `remembersAccounts` is `false`, and the window tells the person their
 * accounts will not be remembered.
 *
 * Reading never fails the app. A file that is not ours is moved aside and
 * the store starts empty; an entry it cannot read, or a token it cannot
 * decrypt, is kept in the file as it was rather than dropped.
 */

/**
 * Whether `safeStorage`'s asynchronous API encrypts with a key the operating
 * system keeps: the macOS Keychain or Windows DPAPI.
 *
 * Linux always answers `false`. There, when the configured secret store
 * (GNOME's Secret Service, KWallet) does not answer, Electron 45's
 * asynchronous encryptor quietly falls back to a key written in Chromium's
 * source and still reports itself available. `getSelectedStorageBackend()`
 * names the configured store, not the one in use, and no other API tells
 * the two apart. So on Linux tokens stay in memory and are never written,
 * even when a secret store is configured.
 */
export const isKeychainEncryption = (
  platform: NodeJS.Platform,
  asyncEncryptionAvailable: boolean,
) => asyncEncryptionAvailable && (platform === "darwin" || platform === "win32");

/** Encrypts session tokens with the operating system's keychain. */
export class TokenCipher extends Context.Service<
  TokenCipher,
  {
    /**
     * Whether encryption is real, not a fixed-key fallback. `false` keeps
     * every token in memory; see `isKeychainEncryption`.
     */
    readonly isAvailable: Effect.Effect<boolean>;
    /** The encrypted text, as base64. */
    encrypt(plainText: string): Effect.Effect<string, TokenCipherFailed>;
    /**
     * The plain text. `shouldReEncrypt` says the keychain's key changed and
     * the value should be encrypted again and saved.
     */
    decrypt(
      encrypted: string,
    ): Effect.Effect<
      { readonly plainText: string; readonly shouldReEncrypt: boolean },
      TokenCipherFailed
    >;
  }
>()("@zeke/desktop/TokenCipher") {}

export class TokenCipherFailed extends Schema.TaggedError<
  TokenCipherFailed,
  { readonly brand: unique symbol }
>()("TokenCipherFailed", { operation: Schema.Literals(["encrypt", "decrypt"]) }) {}

/** The one file that holds the saved accounts. */
export class AccountFile extends Context.Service<
  AccountFile,
  {
    /** The file's text, or `undefined` when there is no file yet. */
    readonly read: Effect.Effect<string | undefined, AccountFileFailed>;
    /** Replaces the file in one step, readable by this user only. */
    write(contents: string): Effect.Effect<void, AccountFileFailed>;
    /** Renames an unreadable file, so it is kept but no longer read. */
    readonly setAside: Effect.Effect<void, AccountFileFailed>;
  }
>()("@zeke/desktop/AccountFile") {}

export class AccountFileFailed extends Schema.TaggedError<
  AccountFileFailed,
  { readonly brand: unique symbol }
>()("AccountFileFailed", { operation: Schema.Literals(["read", "write", "set-aside"]) }) {}

/**
 * Every change applies in memory, for this run. `persisted` says what
 * happened to the file:
 *
 * - `written`: the file has the change. A token that could not be encrypted
 *   was left out (its account then needs a new sign-in next run); that is
 *   logged.
 * - `memory-only`: this run does not write the file at all (no real
 *   encryption, or a file it may not write over), as the window already
 *   says through `remembersAccounts`.
 * - `failed`: the file should have been written and was not.
 */
export interface Persisted {
  readonly persisted: "written" | "memory-only" | "failed";
}

/** One account as the rest of the main process sees it. */
export interface StoredAccount {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  /** `undefined` when the account needs a new sign-in. */
  readonly token: string | undefined;
}

export interface Profile {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

/** The file as written: version 1. */
const AccountsFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    // Entries are decoded one by one, so one bad entry spoils nothing else.
    accounts: Schema.Array(Schema.Unknown),
  }),
);

const FileEntry = Schema.Struct({
  id: AccountId,
  name: Schema.String,
  email: Schema.String,
  /** The session token, encrypted, as base64; `null` when there is none. */
  encryptedToken: Schema.NullOr(Schema.String),
});

type FileEntry = typeof FileEntry.Type;

const decodeAccountsFile = Schema.decodeUnknownEffect(AccountsFile);
const decodeFileEntry = Schema.decodeUnknownOption(FileEntry);

/**
 * An account in memory. `encryptedToken` is what the file holds for it;
 * `null` with a `token` means the token is new and still to be encrypted.
 * A `token` of `undefined` with an `encryptedToken` is a token this
 * computer could not decrypt: it is written back unchanged.
 *
 * `oldEncryptedToken` is the loaded value of a token the keychain asked to
 * encrypt again. It still decrypts, so it is written back if encrypting
 * again fails. Any change to the token clears it.
 */
interface Entry {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly token: string | undefined;
  readonly encryptedToken: string | null;
  readonly oldEncryptedToken: string | null;
}

interface Contents {
  readonly entries: ReadonlyArray<Entry>;
  /** Entries that did not decode, written back as they were. */
  readonly unreadable: ReadonlyArray<unknown>;
}

const empty: Contents = { entries: [], unreadable: [] };

const toStoredAccount = ({ id, name, email, token }: Entry): StoredAccount => ({
  id,
  name,
  email,
  token,
});

export class AccountStore extends Context.Service<
  AccountStore,
  {
    /**
     * `false` when tokens last only until the app quits: no real encryption,
     * or a file this run may not write over.
     */
    readonly remembersAccounts: boolean;
    /** Every account, in the order they were added. */
    readonly accounts: Effect.Effect<ReadonlyArray<StoredAccount>>;
    /**
     * Saves an account's token. A new id adds an account; an id already
     * here (the same person signing in again) replaces its token and its
     * name and email, and returns the token it replaced.
     */
    save(
      profile: Profile,
      token: string,
    ): Effect.Effect<{ readonly replacedToken: string | undefined } & Persisted>;
    /**
     * Updates the name and email the server reported for `token`. Only when
     * the token is still the account's, so an answer about an old token
     * never overwrites a newer sign-in's profile.
     */
    updateProfile(profile: Profile, token: string): Effect.Effect<Persisted>;
    /**
     * Forgets an account's token but keeps the account, now signed out.
     * Only when the token is still `token`, so an answer about an old token
     * never drops a newer one.
     */
    dropToken(id: string, token: string): Effect.Effect<Persisted>;
    /**
     * Forgets an account, and every record in the file with its id, unless
     * it now holds a token other than `token` (`undefined` for a signed-out
     * account): a sign-in that replaced the token meanwhile keeps the
     * account, while a token dropped meanwhile does not. The others stay as
     * they are.
     */
    remove(id: string, token: string | undefined): Effect.Effect<Persisted>;
  }
>()("@zeke/desktop/AccountStore") {
  static readonly layer = Layer.effect(
    AccountStore,
    Effect.gen(function* () {
      const cipher = yield* TokenCipher;
      const file = yield* AccountFile;

      const encrypts = yield* cipher.isAvailable;
      if (!encrypts) {
        yield* Effect.logWarning(
          "No operating system encryption for saved sign-ins: accounts stay in memory for this run.",
        );
      }
      const loaded = encrypts
        ? yield* load(cipher, file)
        : { contents: empty, ok: true, reEncrypt: false };
      // When the file could not be read at all, writing would replace
      // whatever it holds, so this run keeps its accounts in memory, and
      // says so like a computer without a keychain.
      const persists = encrypts && loaded.ok;

      const state = yield* Ref.make(loaded.contents);
      const lock = yield* Semaphore.make(1);

      /**
       * Encrypts a token that is not encrypted yet. When that fails, the
       * entry stays as it is, so the next write tries again, and the file
       * gets its old encrypted value if it has one, or no token: other
       * changes still reach the file.
       */
      const encryptNewToken = (entry: Entry) =>
        entry.token !== undefined && entry.encryptedToken === null
          ? cipher.encrypt(entry.token).pipe(
              Effect.map((encryptedToken) => ({
                entry: { ...entry, encryptedToken, oldEncryptedToken: null },
                tokenLeftOut: false,
              })),
              Effect.orElseSucceed(() => ({
                entry,
                tokenLeftOut: entry.oldEncryptedToken === null,
              })),
            )
          : Effect.succeed({ entry, tokenLeftOut: false });

      /** Writes the whole file from memory. */
      const persist = Effect.gen(function* () {
        if (!persists) {
          return "memory-only" as const;
        }
        const contents = yield* Ref.get(state);
        const results = yield* Effect.forEach(contents.entries, encryptNewToken);
        const entries = results.map((result) => result.entry);
        yield* Ref.set(state, { ...contents, entries });
        const fileEntries: ReadonlyArray<FileEntry> = entries.map((entry) => ({
          id: entry.id,
          name: entry.name,
          email: entry.email,
          encryptedToken: entry.encryptedToken ?? entry.oldEncryptedToken,
        }));
        yield* file.write(
          JSON.stringify({ version: 1, accounts: [...fileEntries, ...contents.unreadable] }),
        );
        if (results.some((result) => result.tokenLeftOut)) {
          yield* Effect.logWarning(
            "A session token could not be encrypted; its account was saved signed out.",
          );
        }
        return "written" as const;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`Saving the accounts failed (${error.operation})`).pipe(
            Effect.as("failed" as const),
          ),
        ),
      );

      /**
       * Applies `update` in memory, then saves; one change at a time.
       * `update` returns what the change reports and the new contents; the
       * result adds what happened to the file.
       */
      const modifyContents = <A extends object>(
        update: (contents: Contents) => readonly [A, Contents],
      ) =>
        lock.withPermit(
          Effect.gen(function* () {
            const result = yield* Ref.modify(state, update);
            const persisted = yield* persist;
            return { ...result, persisted };
          }),
        );

      /** A change with nothing to report besides what happened to the file. */
      const nothingElse = {};

      const modifyEntries = (update: (entries: ReadonlyArray<Entry>) => ReadonlyArray<Entry>) =>
        modifyContents((contents) => [
          nothingElse,
          { ...contents, entries: update(contents.entries) },
        ]);

      // A key change in the keychain asks for tokens to be encrypted again.
      if (loaded.reEncrypt) {
        yield* persist;
      }

      return AccountStore.of({
        remembersAccounts: persists,

        accounts: Ref.get(state).pipe(Effect.map(({ entries }) => entries.map(toStoredAccount))),

        save: (profile, token) =>
          modifyContents((contents) => {
            const entry: Entry = {
              ...profile,
              token,
              encryptedToken: null,
              oldEncryptedToken: null,
            };
            const existing = contents.entries.find((known) => known.id === profile.id);
            const entries =
              existing === undefined
                ? [...contents.entries, entry]
                : contents.entries.map((known) => (known.id === profile.id ? entry : known));
            return [{ replacedToken: existing?.token }, { ...contents, entries }];
          }),

        updateProfile: ({ id, name, email }, token) =>
          modifyEntries((entries) =>
            entries.map((entry) =>
              entry.id === id && entry.token === token ? { ...entry, name, email } : entry,
            ),
          ),

        dropToken: (id, token) =>
          modifyEntries((entries) =>
            entries.map((entry) =>
              entry.id === id && entry.token === token
                ? { ...entry, token: undefined, encryptedToken: null, oldEncryptedToken: null }
                : entry,
            ),
          ),

        remove: (id, token) =>
          modifyContents((contents) => {
            const entry = contents.entries.find((known) => known.id === id);
            // A dropped token is the same token having died; only a
            // different one, from a newer sign-in, keeps the account.
            if (entry !== undefined && entry.token !== undefined && entry.token !== token) {
              return [nothingElse, contents];
            }
            return [
              nothingElse,
              {
                entries: contents.entries.filter((known) => known.id !== id),
                // A damaged file can hold the same id twice; the copy was set
                // aside as unreadable. Remove it too, or it would come back on
                // the next start.
                unreadable: contents.unreadable.filter((raw) => !hasId(raw, id)),
              },
            ];
          }),
      });
    }),
  );
}

/** Whether a record that did not decode still names the account `id`. */
const hasId = (raw: unknown, id: string) =>
  typeof raw === "object" && raw !== null && "id" in raw && raw.id === id;

/**
 * Reads the file. `ok` is `false` when it could not be read at all, so
 * nothing may be written over it.
 */
const load = (cipher: TokenCipher["Service"], file: AccountFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(Effect.option);
    if (Option.isNone(text)) {
      yield* Effect.logWarning("Reading the saved accounts failed; this run keeps them in memory.");
      return { contents: empty, ok: false, reEncrypt: false };
    }
    if (text.value === undefined) {
      return { contents: empty, ok: true, reEncrypt: false };
    }
    const decoded = yield* decodeAccountsFile(text.value).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      // Not a file this version wrote. Keep it under another name, so a
      // later write cannot destroy it, and start empty.
      yield* Effect.logWarning("The saved accounts file was unreadable; it was set aside.");
      const setAside = yield* file.setAside.pipe(Effect.option);
      return { contents: empty, ok: Option.isSome(setAside), reEncrypt: false };
    }

    const entries: Array<Entry> = [];
    const unreadable: Array<unknown> = [];
    let reEncrypt = false;
    for (const raw of decoded.value.accounts) {
      const entry = decodeFileEntry(raw);
      if (Option.isNone(entry) || entries.some((known) => known.id === entry.value.id)) {
        unreadable.push(raw);
        continue;
      }
      const { encryptedToken } = entry.value;
      const decrypted =
        encryptedToken === null
          ? Option.none()
          : yield* cipher.decrypt(encryptedToken).pipe(Effect.option);
      if (encryptedToken !== null && Option.isNone(decrypted)) {
        yield* Effect.logWarning(
          "A saved sign-in could not be decrypted; that account is signed out.",
        );
      }
      const shouldReEncrypt = Option.isSome(decrypted) && decrypted.value.shouldReEncrypt;
      reEncrypt ||= shouldReEncrypt;
      entries.push({
        ...entry.value,
        token: Option.isSome(decrypted) ? decrypted.value.plainText : undefined,
        // `null` makes the next write encrypt the token again.
        encryptedToken: shouldReEncrypt ? null : encryptedToken,
        oldEncryptedToken: shouldReEncrypt ? encryptedToken : null,
      });
    }
    if (unreadable.length > 0) {
      yield* Effect.logWarning(
        `${unreadable.length} saved account entries were unreadable; they are kept as they were.`,
      );
    }
    return { contents: { entries, unreadable }, ok: true, reEncrypt };
  });
