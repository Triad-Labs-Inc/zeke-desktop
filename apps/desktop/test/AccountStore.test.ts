import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { AccountStore, isKeychainEncryption } from "../src/main/accounts/AccountStore.ts";
import {
  ada,
  grace,
  makeMemoryFile,
  makeTestCipher,
  type MemoryFile,
  sealForTest,
} from "./accountsFakes.ts";

const storeLayer = (file: MemoryFile, cipher = makeTestCipher()) =>
  AccountStore.layer.pipe(Layer.provide([file.layer, cipher.layer]));

/** Runs `use` with a store over `file`, as one run of the app. */
const withStore = <A, E>(
  file: MemoryFile,
  use: (store: AccountStore["Service"]) => Effect.Effect<A, E>,
  cipher = makeTestCipher(),
) =>
  Effect.gen(function* () {
    const store = yield* AccountStore;
    return yield* use(store);
  }).pipe(Effect.provide(storeLayer(file, cipher)));

const fileWith = (accounts: ReadonlyArray<unknown>) =>
  makeMemoryFile(JSON.stringify({ version: 1, accounts }));

describe("AccountStore", () => {
  it.effect("encrypts each token, keeps it across runs, and never writes it in plain text", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "ada-token");
          yield* store.save(grace, "grace-token");
        }),
      );

      assert.isDefined(file.contents);
      assert.notInclude(file.contents ?? "", "ada-token");
      assert.notInclude(file.contents ?? "", "grace-token");
      assert.include(file.contents ?? "", sealForTest("ada-token"));
      assert.include(file.contents ?? "", "ada@test.invalid");

      // The next run reads both back.
      const accounts = yield* withStore(file, (store) => store.accounts);
      assert.deepStrictEqual(accounts, [
        { ...ada, token: "ada-token" },
        { ...grace, token: "grace-token" },
      ]);
    }),
  );

  it.effect("replaces the token of an account that signs in again, and returns the old one", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const result = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "first-token");
          yield* store.save(grace, "grace-token");
          const saved = yield* store.save({ ...ada, name: "Ada L." }, "second-token");
          return { saved, accounts: yield* store.accounts };
        }),
      );
      assert.strictEqual(result.saved.replacedToken, "first-token");
      assert.deepStrictEqual(result.accounts, [
        { ...ada, name: "Ada L.", token: "second-token" },
        { ...grace, token: "grace-token" },
      ]);
      assert.notInclude(file.contents ?? "", sealForTest("first-token"));
    }),
  );

  it.effect("removes one account and leaves the others", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "ada-token");
          yield* store.save(grace, "grace-token");
          yield* store.remove(ada.id, "ada-token");
        }),
      );
      const accounts = yield* withStore(file, (store) => store.accounts);
      assert.deepStrictEqual(accounts, [{ ...grace, token: "grace-token" }]);
    }),
  );

  it.effect("keeps an account whose token changed since the removal was asked for", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const accounts = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "new-token");
          yield* store.remove(ada.id, "old-token");
          return yield* store.accounts;
        }),
      );
      assert.deepStrictEqual(accounts, [{ ...ada, token: "new-token" }]);
    }),
  );

  it.effect("removes an account whose token was dropped since the removal was asked for", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const accounts = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "ada-token");
          // A 401 dropped the token while the sign-out waited for the server.
          yield* store.dropToken(ada.id, "ada-token");
          yield* store.remove(ada.id, "ada-token");
          return yield* store.accounts;
        }),
      );
      assert.deepStrictEqual(accounts, []);
    }),
  );

  it.effect("removing an account also removes a duplicate record of it from the file", () =>
    Effect.gen(function* () {
      const file = fileWith([
        { ...ada, encryptedToken: sealForTest("ada-token") },
        { ...ada, name: "Ada again", encryptedToken: sealForTest("ada-copy") },
        { ...grace, encryptedToken: sealForTest("grace-token") },
      ]);
      yield* withStore(file, (store) => store.remove(ada.id, "ada-token"));
      assert.notInclude(file.contents ?? "", ada.id);
      // The next run does not bring the copy back.
      const accounts = yield* withStore(file, (store) => store.accounts);
      assert.deepStrictEqual(accounts, [{ ...grace, token: "grace-token" }]);
    }),
  );

  it.effect("updates a profile only while the token it was checked with is the account's", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const accounts = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "new-token");
          yield* store.updateProfile({ ...ada, name: "Old answer" }, "old-token");
          return yield* store.accounts;
        }),
      );
      assert.deepStrictEqual(accounts, [{ ...ada, token: "new-token" }]);
    }),
  );

  it.effect(
    "of two saves for one account at the same time, each reports the token it replaced",
    () =>
      Effect.gen(function* () {
        const file = makeMemoryFile();
        const cipher = makeTestCipher();
        const replaced = yield* withStore(
          file,
          (store) =>
            Effect.gen(function* () {
              yield* store.save(ada, "first-token");
              // Saves now pause while encrypting, so the next ones wait their turn.
              cipher.yieldOnEncrypt = true;
              const results = yield* Effect.all(
                [
                  store.save(grace, "grace-token"),
                  store.save(ada, "second-token"),
                  store.save(ada, "third-token"),
                ],
                { concurrency: "unbounded" },
              );
              return results.slice(1).map((result) => result.replacedToken);
            }),
          cipher,
        );
        // Each token is replaced once, so each old session is ended once.
        assert.sameMembers(replaced, ["first-token", "second-token"]);
      }),
  );

  it.effect("drops a token only while it is still the account's token", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const accounts = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "new-token");
          // An answer about an older token must not drop the new one.
          yield* store.dropToken(ada.id, "old-token");
          yield* store.save(grace, "grace-token");
          yield* store.dropToken(grace.id, "grace-token");
          return yield* store.accounts;
        }),
      );
      assert.deepStrictEqual(accounts, [
        { ...ada, token: "new-token" },
        { ...grace, token: undefined },
      ]);
    }),
  );

  it.effect(
    "starts empty with no file, and with a file that is not ours, which it sets aside",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* withStore(makeMemoryFile(), (store) => store.accounts), []);

        const corrupt = makeMemoryFile("{ this is not json");
        const accounts = yield* withStore(corrupt, (store) =>
          Effect.gen(function* () {
            const before = yield* store.accounts;
            yield* store.save(ada, "ada-token");
            return before;
          }),
        );
        assert.deepStrictEqual(accounts, []);
        // The unreadable file is kept, not overwritten.
        assert.deepStrictEqual(corrupt.setAside, ["{ this is not json"]);
        assert.include(corrupt.contents ?? "", ada.email);
      }),
  );

  it.effect(
    "keeps entries it cannot read and tokens it cannot decrypt, instead of dropping them",
    () =>
      Effect.gen(function* () {
        const strangeEntry = { something: "from a newer version" };
        const file = fileWith([
          { ...ada, encryptedToken: sealForTest("ada-token") },
          strangeEntry,
          { ...grace, encryptedToken: "bm90IHNlYWxlZA==" },
        ]);
        const accounts = yield* withStore(file, (store) =>
          Effect.gen(function* () {
            const before = yield* store.accounts;
            // Any write keeps the two entries it could not use.
            yield* store.updateProfile({ ...ada, name: "Ada L." }, "ada-token");
            return before;
          }),
        );
        assert.deepStrictEqual(accounts, [
          { ...ada, token: "ada-token" },
          // Undecryptable: listed as needing a new sign-in.
          { ...grace, token: undefined },
        ]);
        const written = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ accounts: Schema.Array(Schema.Unknown) })),
        )(file.contents);
        assert.deepStrictEqual(written.accounts, [
          { ...ada, name: "Ada L.", encryptedToken: sealForTest("ada-token") },
          { ...grace, encryptedToken: "bm90IHNlYWxlZA==" },
          strangeEntry,
        ]);
      }),
  );

  it.effect("keeps tokens in memory only, and leaves the file alone, without real encryption", () =>
    Effect.gen(function* () {
      const earlier = JSON.stringify({
        version: 1,
        accounts: [{ ...grace, encryptedToken: sealForTest("grace-token") }],
      });
      const file = makeMemoryFile(earlier);
      const result = yield* withStore(
        file,
        (store) =>
          Effect.gen(function* () {
            yield* store.save(ada, "ada-token");
            return { remembers: store.remembersAccounts, accounts: yield* store.accounts };
          }),
        makeTestCipher({ available: false }),
      );
      assert.isFalse(result.remembers);
      assert.deepStrictEqual(result.accounts, [{ ...ada, token: "ada-token" }]);
      assert.strictEqual(file.contents, earlier);
      assert.strictEqual(file.writes, 0);
    }),
  );

  it.effect("does not write over a file it could not read", () =>
    Effect.gen(function* () {
      const file = fileWith([{ ...grace, encryptedToken: sealForTest("grace-token") }]);
      const before = file.contents;
      file.failRead = true;
      const result = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          const saved = yield* store.save(ada, "ada-token");
          return { saved, remembers: store.remembersAccounts };
        }),
      );
      assert.isUndefined(result.saved.replacedToken);
      // The window is told this run's sign-ins will not be remembered.
      assert.isFalse(result.remembers);
      assert.strictEqual(file.contents, before);
      assert.strictEqual(file.writes, 0);
    }),
  );

  it.effect("says it will not remember accounts when an unreadable file cannot be set aside", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile("{ this is not json");
      file.failSetAside = true;
      const remembers = yield* withStore(file, (store) =>
        store.save(ada, "ada-token").pipe(Effect.as(store.remembersAccounts)),
      );
      assert.isFalse(remembers);
      assert.strictEqual(file.contents, "{ this is not json");
      assert.strictEqual(file.writes, 0);
    }),
  );

  it.effect("reports a change it could not save, and keeps it for this run", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const result = yield* withStore(file, (store) =>
        Effect.gen(function* () {
          yield* store.save(ada, "first-token");
          file.failWrite = true;
          const saved = yield* store.save(ada, "second-token");
          return { saved, accounts: yield* store.accounts };
        }),
      );
      // The change applied, so the replaced token is still reported.
      assert.deepStrictEqual(result.saved, { replacedToken: "first-token", persisted: "failed" });
      assert.deepStrictEqual(result.accounts, [{ ...ada, token: "second-token" }]);
    }),
  );

  it.effect("writes a token it cannot encrypt as signed out, so other changes still save", () =>
    Effect.gen(function* () {
      const file = makeMemoryFile();
      const cipher = makeTestCipher();
      const results = yield* withStore(
        file,
        (store) =>
          Effect.gen(function* () {
            yield* store.save(grace, "grace-token");
            cipher.refuseToEncrypt = "ada-token";
            const addAda = yield* store.save(ada, "ada-token");
            const removeGrace = yield* store.remove(grace.id, "grace-token");
            return { addAda, removeGrace, accounts: yield* store.accounts };
          }),
        cipher,
      );
      // Both writes happened; only Ada's token was left out of the file.
      assert.strictEqual(results.addAda.persisted, "written");
      assert.strictEqual(results.removeGrace.persisted, "written");
      // This run keeps Ada's token; the file has her without it, and no Grace.
      assert.deepStrictEqual(results.accounts, [{ ...ada, token: "ada-token" }]);
      const written: unknown = JSON.parse(file.contents ?? "");
      assert.deepStrictEqual(written, { version: 1, accounts: [{ ...ada, encryptedToken: null }] });
    }),
  );

  it.effect("encrypts tokens again when the keychain asks for it", () =>
    Effect.gen(function* () {
      const file = fileWith([{ ...ada, encryptedToken: sealForTest("ada-token") }]);
      const cipher = makeTestCipher();
      cipher.reEncrypt = true;
      yield* withStore(file, (store) => store.accounts, cipher);
      assert.strictEqual(cipher.encryptions, 1);
      assert.strictEqual(file.writes, 1);
    }),
  );

  it.effect("keeps the old encrypted token when encrypting it again fails", () =>
    Effect.gen(function* () {
      const original = sealForTest("ada-token");
      const file = fileWith([{ ...ada, encryptedToken: original }]);
      const cipher = makeTestCipher();
      cipher.reEncrypt = true;
      cipher.refuseToEncrypt = "ada-token";
      yield* withStore(file, (store) => store.save(grace, "grace-token"), cipher);
      assert.include(file.contents ?? "", original);

      // The next run, with the keychain working again, still has Ada signed in.
      const accounts = yield* withStore(file, (store) => store.accounts);
      assert.deepStrictEqual(accounts[0], { ...ada, token: "ada-token" });
    }),
  );
});

describe("isKeychainEncryption", () => {
  it("trusts the macOS Keychain and Windows DPAPI when they are available", () => {
    assert.isTrue(isKeychainEncryption("darwin", true));
    assert.isTrue(isKeychainEncryption("win32", true));
    assert.isFalse(isKeychainEncryption("darwin", false));
  });

  it("never trusts Linux, even with a secret store configured and encryption reported available", () => {
    // Electron reports the configured store and `available` even when its
    // encryptor fell back to a fixed key, so nothing on Linux proves real
    // encryption.
    assert.isFalse(isKeychainEncryption("linux", true));
  });
});
