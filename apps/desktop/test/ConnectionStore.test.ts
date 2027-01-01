import { assert, describe, it } from "@effect/vitest";
import { unlistedAppRules } from "@zeke/shared/connectionRules";
import { Effect, Fiber, Layer, Logger, Redacted } from "effect";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach } from "vitest";
import {
  ConnectionAccountGone,
  type ConnectionSecrets,
  ConnectionInvalid,
  ConnectionLimitReached,
  ConnectionNotFound,
  ConnectionSignInReplaced,
  ConnectionStore,
  type ConnectionStoreChange,
  ConnectionStoreFailed,
  type NewConnection,
} from "../src/main/connections/ConnectionStore.ts";
import { stateOf } from "../src/main/connections/connectionCatalog.ts";
import {
  fingerprintOfTool,
  legacyFingerprintOfTool,
} from "../src/main/connections/connectionTools.ts";
import {
  connectionFileName,
  ConnectionFiles,
  nodeConnectionFiles,
} from "../src/main/connections/connectionVault.ts";
import { makeTestCipher } from "./accountsFakes.ts";

const secret = "refresh-token-nobody-may-see";
const signInWith = (refreshToken: string): ConnectionSecrets =>
  Redacted.make({ version: 1, data: { tokens: { refreshToken }, issuer: "https://example.com" } });
const refreshTokenOf = (signIn: ConnectionSecrets | null) =>
  signIn === null ? null : JSON.stringify(Redacted.value(signIn).data);

const fingerprint = "a".repeat(64);
const tracker: NewConnection = {
  appId: "tracker",
  name: "Tracker",
  server: { _tag: "remote", url: "https://mcp.example.com/mcp" },
  accountLabel: "ada@example.com",
  workspaceIds: ["ws-1"],
  rules: unlistedAppRules,
  acceptedTools: { search: fingerprint },
  catalog: [
    {
      name: "search",
      title: "Search",
      description: "Finds issues",
      inputSchema: { type: "object" },
      group: "read",
      fingerprint,
    },
  ],
  isOnInNewThreads: true,
  stillAsksInFullAccess: false,
  trust: null,
  signIn: signInWith(secret),
};

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const makeFolder = () => {
  const root = mkdtempSync(path.join(tmpdir(), "zeke-connections-"));
  folders.push(root);
  return path.join(root, "connections");
};

/** Runs `use` with a store over `folder`, as one run of the app. */
const withStore = <A, E>(
  folder: string,
  use: (store: ConnectionStore["Service"]) => Effect.Effect<A, E>,
  options: {
    readonly cipher?: ReturnType<typeof makeTestCipher>;
    readonly files?: Layer.Layer<ConnectionFiles>;
  } = {},
) =>
  Effect.gen(function* () {
    return yield* use(yield* ConnectionStore);
  }).pipe(
    Effect.provide(
      ConnectionStore.layer.pipe(
        Layer.provide([
          (options.cipher ?? makeTestCipher()).layer,
          options.files ?? nodeConnectionFiles(folder),
        ]),
      ),
    ),
  );

/** The real files, whose next writes a test can make fail. */
const failingFiles = (folder: string) => {
  const failing = { write: false, remove: false };
  const layer = Layer.effect(
    ConnectionFiles,
    Effect.gen(function* () {
      const real = yield* ConnectionFiles;
      return ConnectionFiles.of({
        ...real,
        write: (name, contents) =>
          failing.write
            ? Effect.fail(new ConnectionStoreFailed({ operation: "write" }))
            : real.write(name, contents),
        remove: (name) =>
          failing.remove
            ? Effect.fail(new ConnectionStoreFailed({ operation: "delete" }))
            : real.remove(name),
      });
    }),
  ).pipe(Layer.provide(nodeConnectionFiles(folder)));
  return Object.assign(failing, { layer });
};

const fileOf = (folder: string, accountId: string) =>
  path.join(folder, connectionFileName(accountId));

describe("ConnectionStore", () => {
  it.effect("keeps a connection across runs, in an encrypted file only this user can read", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const created = yield* withStore(folder, (store) => store.create("ada", tracker));
      assert.isTrue(created.isSignedIn);

      const text = readFileSync(fileOf(folder, "ada"), "utf8");
      for (const plain of [secret, "Tracker", "example.com", "ws-1", "ada"]) {
        assert.notInclude(text, plain);
      }
      assert.deepStrictEqual(readdirSync(folder), [connectionFileName("ada")]);
      if (process.platform !== "win32") {
        assert.strictEqual(statSync(fileOf(folder, "ada")).mode & 0o777, 0o600);
        assert.strictEqual(statSync(folder).mode & 0o777, 0o700);
      }

      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          assert.isFalse(store.endsWithApp);
          assert.deepStrictEqual(yield* store.list("ada"), [created]);
          const { signIn } = yield* store.readSignIn("ada", created.connectionId);
          assert.include(refreshTokenOf(signIn) ?? "", secret);
        }),
      );
    }),
  );

  it.effect("never shows a sign-in in anything it hands out, says or logs", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const seen: Array<unknown> = [];
      const cipher = makeTestCipher();
      const files = failingFiles(folder);
      yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            yield* store.changes((change) => Effect.sync(() => seen.push(change)));
            const made = yield* store.create("ada", tracker);
            seen.push(made, yield* store.list("ada"));
            seen.push(yield* store.readSignIn("ada", made.connectionId));
            const save = (signIn: ConnectionSecrets, generation: number) =>
              store.saveSignIn("ada", made.connectionId, generation, signIn).pipe(Effect.flip);
            seen.push(yield* save(signInWith(secret), 7));
            seen.push(
              yield* save(
                // A sign-in that is no plain data.
                Redacted.make({ version: 0.5, data: { secret } }),
                0,
              ),
            );
            files.write = true;
            seen.push(yield* save(signInWith(secret), 0));
          }),
        { cipher, files: files.layer },
      );
      // A file whose words decrypt, but are not what this version writes.
      const broken = Buffer.from(`sealed:{"version":9,"token":"${secret}"}`).toString("base64");
      writeFileSync(fileOf(folder, "ada"), JSON.stringify({ version: 1, encrypted: broken }));
      yield* withStore(folder, (store) => store.list("ada"));

      assert.isAtLeast(seen.length, 7);
      for (const one of seen) {
        assert.notInclude(JSON.stringify(one), secret);
        assert.notInclude(inspect(one, { depth: 20, showHidden: true }), secret);
        assert.notInclude(String(one), secret);
      }
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message, cause }) => {
            assert.notInclude(inspect([message, cause], { depth: 20 }), secret);
          }),
        ]),
      ),
    ),
  );

  it.effect("keeps two accounts apart, even when their files are swapped", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          const ofAda = yield* store.create("ada", tracker);
          assert.deepStrictEqual(yield* store.list("grace"), []);
          for (const refused of [
            store.get("grace", ofAda.connectionId),
            store.readSignIn("grace", ofAda.connectionId),
            store.update("grace", ofAda.connectionId, () => ({ name: "Mine" })),
            store.saveSignIn("grace", ofAda.connectionId, 0, signInWith("other")),
            store.clearSignIn("grace", ofAda.connectionId),
          ]) {
            assert.instanceOf(yield* Effect.flip(refused), ConnectionNotFound);
          }
          yield* store.remove("grace", ofAda.connectionId);
          assert.deepStrictEqual(yield* store.list("ada"), [ofAda]);
        }),
      );

      writeFileSync(fileOf(folder, "grace"), readFileSync(fileOf(folder, "ada")));
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* store.list("grace"), []);
          assert.lengthOf(yield* store.list("ada"), 1);
        }),
      );
    }),
  );

  it.effect("sets an unreadable file aside, whole, and leaves the other accounts alone", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          yield* store.create("ada", tracker);
          yield* store.create("grace", tracker);
        }),
      );
      const undecryptable = JSON.stringify({ version: 1, encrypted: "bm90IHNlYWxlZA==" });
      writeFileSync(fileOf(folder, "ada"), undecryptable);
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* store.list("ada"), []);
          assert.lengthOf(yield* store.list("grace"), 1);
          yield* store.create("ada", { ...tracker, name: "New" });
        }),
      );
      const aside = readdirSync(folder).filter((file) => file.includes(".unreadable-"));
      assert.lengthOf(aside, 1);
      assert.strictEqual(readFileSync(path.join(folder, aside[0]!), "utf8"), undecryptable);
    }),
  );

  it.effect("writes over nothing it could not read or set aside", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      // A folder in the file's place can't be read.
      mkdirSync(path.join(fileOf(folder, "ada"), "kept"), { recursive: true });
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          const failure = yield* store.create("ada", tracker).pipe(Effect.flip);
          assert.instanceOf(failure, ConnectionStoreFailed);
          assert.strictEqual(failure.operation, "read");
        }),
      );
      assert.isTrue(existsSync(path.join(fileOf(folder, "ada"), "kept")));
    }),
  );

  it.effect("without encryption keeps everything in memory and writes nothing", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const cipher = makeTestCipher({ available: false });
      yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            assert.isTrue(store.endsWithApp);
            const { connectionId } = yield* store.create("ada", tracker);
            yield* store.saveSignIn("ada", connectionId, 0, signInWith("second"));
            assert.lengthOf(yield* store.list("ada"), 1);
          }),
        { cipher },
      );
      assert.isFalse(existsSync(folder));
      assert.strictEqual(cipher.encryptions, 0);
      yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* store.list("ada"), []);
          }),
        { cipher },
      );
    }),
  );

  it.effect(
    "after a crash between write and rename has the old connections, and no leftovers",
    () =>
      Effect.gen(function* () {
        const folder = makeFolder();
        const made = yield* withStore(folder, (store) => store.create("ada", tracker));
        const halfWritten = `${fileOf(folder, "ada")}.0000.tmp`;
        writeFileSync(halfWritten, '{"version":1,"encr');
        yield* withStore(folder, (store) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* store.list("ada"), [made]);
          }),
        );
        assert.isFalse(existsSync(halfWritten));
      }),
  );

  it.effect("a change that could not be saved did not happen, and is not told", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const files = failingFiles(folder);
      const told: Array<ConnectionStoreChange["kind"]> = [];
      yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            const { connectionId } = yield* store.create("ada", tracker);
            yield* store.changes(({ kind }) => Effect.sync(() => told.push(kind)));
            files.write = true;
            const failure = yield* store
              .saveSignIn("ada", connectionId, 0, signInWith("second"))
              .pipe(Effect.flip);
            assert.instanceOf(failure, ConnectionStoreFailed);
            const { generation, signIn } = yield* store.readSignIn("ada", connectionId);
            assert.strictEqual(generation, 0);
            assert.include(refreshTokenOf(signIn) ?? "", secret);
            assert.deepStrictEqual(told, []);
          }),
        { files: files.layer },
      );
    }),
  );

  it.effect("counts every one of many changes at once, in memory and on the disk", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const cipher = makeTestCipher();
      cipher.yieldOnEncrypt = true;
      const names = Array.from({ length: 20 }, (_, index) => `tool-${index}`);
      const { connectionId } = yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            const made = yield* store.create("ada", tracker);
            yield* Effect.forEach(
              names,
              (name) =>
                store.update("ada", made.connectionId, ({ rules }) => ({
                  rules: { ...rules, tools: { ...rules.tools, [name]: "block" } },
                })),
              { concurrency: "unbounded" },
            );
            return made;
          }),
        { cipher },
      );
      const { rules } = yield* withStore(folder, (store) => store.get("ada", connectionId));
      assert.sameMembers(Object.keys(rules.tools), names);
    }),
  );

  it.effect("finishes saving a change whose caller stopped waiting", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const cipher = makeTestCipher();
      yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            const { connectionId } = yield* store.create("ada", tracker);
            cipher.yieldOnEncrypt = true;
            const saving = yield* Effect.forkChild(
              store.saveSignIn("ada", connectionId, 0, signInWith("second")),
            );
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(saving);
            const inMemory = yield* store.readSignIn("ada", connectionId);
            const onDisk = yield* withStore(folder, (next) => next.readSignIn("ada", connectionId));
            assert.strictEqual(inMemory.generation, onDisk.generation);
            assert.strictEqual(refreshTokenOf(inMemory.signIn), refreshTokenOf(onDisk.signIn));
          }),
        { cipher },
      );
    }),
  );

  it.effect("refuses a sign-in that a newer one, a sign-out or a removal overtook", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          const { connectionId } = yield* store.create("ada", tracker);
          const save = (generation: number, token: string) =>
            store.saveSignIn("ada", connectionId, generation, signInWith(token));

          assert.strictEqual(yield* save(0, "second"), 1);
          assert.instanceOf(yield* save(0, "late").pipe(Effect.flip), ConnectionSignInReplaced);
          // An app that refused the old sign-in says nothing about the new one.
          assert.instanceOf(
            yield* store.clearSignIn("ada", connectionId, 0).pipe(Effect.flip),
            ConnectionSignInReplaced,
          );
          assert.include(
            refreshTokenOf((yield* store.readSignIn("ada", connectionId)).signIn) ?? "",
            "second",
          );

          yield* store.clearSignIn("ada", connectionId);
          assert.instanceOf(yield* save(1, "late").pipe(Effect.flip), ConnectionSignInReplaced);
          assert.isFalse((yield* store.get("ada", connectionId)).isSignedIn);

          // Nobody else could tell which sign-in went with it, and so which one the app is to forget.
          yield* save(2, "last");
          const removed = yield* store.remove("ada", connectionId);
          assert.include(refreshTokenOf(removed?.signIn ?? null) ?? "", "last");
          assert.isUndefined(yield* store.remove("ada", connectionId));
          assert.instanceOf(yield* save(3, "late").pipe(Effect.flip), ConnectionNotFound);
        }),
      );
    }),
  );

  it.effect("never sends a sign-in or a trust along to another server", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          const trust = { fingerprint, trustedAt: new Date(0).toISOString() };
          const { connectionId } = yield* store.create("ada", { ...tracker, trust });
          const same = yield* store.update("ada", connectionId, ({ server }) => ({
            server: { ...server },
            name: "Renamed",
          }));
          assert.isTrue(same.isSignedIn);
          assert.deepStrictEqual(same.trust, trust);
          const moved = yield* store.update("ada", connectionId, () => ({
            server: { _tag: "remote", url: "https://elsewhere.example.com/mcp" },
          }));
          assert.isFalse(moved.isSignedIn);
          assert.isNull(moved.trust);
          assert.strictEqual(moved.signInGeneration, same.signInGeneration + 1);
        }),
      );
    }),
  );

  it.effect("grants only the workspaces it is given, and drops the ones that are lost", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          const both = yield* store.create("ada", { ...tracker, workspaceIds: ["ws-1", "ws-2"] });
          const none = yield* store.create("ada", { ...tracker, workspaceIds: [] });
          const told: Array<ConnectionStoreChange> = [];
          yield* store.changes((change) => Effect.sync(() => told.push(change)));
          yield* store.keepWorkspaces("ada", ["ws-2", "ws-3"]);
          yield* store.keepWorkspaces("ada", ["ws-2", "ws-3"]);
          assert.deepStrictEqual(
            (yield* store.list("ada")).map((one) => one.workspaceIds),
            [["ws-2"], []],
          );
          assert.deepStrictEqual(told, [
            { kind: "updated", accountId: "ada", connectionId: both.connectionId },
          ]);
          assert.deepStrictEqual(none.workspaceIds, []);
        }),
      );
    }),
  );

  it.effect("forgets an account with every copy of its file, and takes none until it is back", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          yield* store.create("ada", tracker);
          yield* store.create("grace", tracker);
          writeFileSync(`${fileOf(folder, "ada")}.unreadable-1`, "old");
          writeFileSync(`${fileOf(folder, "ada")}.1.tmp`, "half");
          const told: Array<ConnectionStoreChange> = [];
          // A follower may use the store.
          yield* store.changes((change) =>
            store.list("ada").pipe(
              Effect.orDie,
              Effect.map(() => told.push(change)),
            ),
          );
          yield* store.forgetAccount("ada");
          assert.deepStrictEqual(told, [{ kind: "account_forgotten", accountId: "ada" }]);
          assert.deepStrictEqual(readdirSync(folder), [connectionFileName("grace")]);
          assert.deepStrictEqual(yield* store.list("ada"), []);
          assert.instanceOf(
            yield* store.create("ada", tracker).pipe(Effect.flip),
            ConnectionAccountGone,
          );
          assert.deepStrictEqual(readdirSync(folder), [connectionFileName("grace")]);
          yield* store.allowAccount("ada");
          yield* store.create("ada", tracker);
          assert.lengthOf(yield* store.list("ada"), 1);
        }),
      );
    }),
  );

  it.effect("deletes the file of an earlier run even while there is no encryption", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) => store.create("ada", tracker));
      yield* withStore(folder, (store) => store.forgetAccount("ada"), {
        cipher: makeTestCipher({ available: false }),
      });
      assert.deepStrictEqual(readdirSync(folder), []);
    }),
  );

  it.effect("leaves nothing in use when the file can't be deleted, and says so", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const files = failingFiles(folder);
      yield* withStore(
        folder,
        (store) =>
          Effect.gen(function* () {
            yield* store.create("ada", tracker);
            files.remove = true;
            assert.instanceOf(
              yield* store.forgetAccount("ada").pipe(Effect.flip),
              ConnectionStoreFailed,
            );
            yield* store.allowAccount("ada");
            assert.deepStrictEqual(yield* store.list("ada"), []);
            assert.instanceOf(
              yield* store.create("ada", tracker).pipe(Effect.flip),
              ConnectionAccountGone,
            );
            files.remove = false;
            yield* store.allowAccount("ada");
            assert.deepStrictEqual(readdirSync(folder), []);
            yield* store.create("ada", tracker);
          }),
        { files: files.layer },
      );
    }),
  );

  it.effect("never brings back, after a restart, a file that could not be deleted", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) => store.create("ada", tracker));
      const saved = readFileSync(fileOf(folder, "ada"));
      // A folder in the file's place stands for one that can't be deleted.
      rmSync(fileOf(folder, "ada"));
      mkdirSync(fileOf(folder, "ada"));
      yield* withStore(folder, (store) => store.forgetAccount("ada").pipe(Effect.flip));
      rmSync(fileOf(folder, "ada"), { recursive: true });
      writeFileSync(fileOf(folder, "ada"), saved);
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* store.list("ada"), []);
          assert.deepStrictEqual(readdirSync(folder), []);
        }),
      );
    }),
  );

  it.effect(
    "a sign-in right behind a sign-out waits to see whether the file could be deleted",
    () =>
      Effect.gen(function* () {
        const folder = makeFolder();
        const files = failingFiles(folder);
        files.remove = true;
        yield* withStore(
          folder,
          (store) =>
            Effect.gen(function* () {
              yield* Effect.all(
                // The first holds the lock while the others queue for it.
                [
                  store.create("ada", tracker),
                  store.forgetAccount("ada").pipe(Effect.flip),
                  store.allowAccount("ada"),
                ],
                { concurrency: "unbounded" },
              );
              assert.instanceOf(
                yield* store.create("ada", tracker).pipe(Effect.flip),
                ConnectionAccountGone,
              );
            }),
          { files: files.layer },
        );
      }),
  );

  it.effect("a mark left by a failed delete never deletes what is saved later", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) =>
        Effect.gen(function* () {
          yield* store.create("ada", tracker);
          writeFileSync(`${fileOf(folder, "ada")}.deleted`, "");
          yield* store.create("ada", tracker);
        }),
      );
      assert.lengthOf(yield* withStore(folder, (store) => store.list("ada")), 2);
    }),
  );

  it.effect("encrypts again when the keychain's key changed", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      yield* withStore(folder, (store) => store.create("ada", tracker));
      const cipher = makeTestCipher();
      cipher.reEncrypt = true;
      yield* withStore(folder, (store) => store.list("ada"), { cipher });
      assert.strictEqual(cipher.encryptions, 1);
    }),
  );

  it.effect(
    "migrates legacy 3-field fingerprints in memory without rewriting disk or approving changed tools",
    () =>
      Effect.gen(function* () {
        const folder = makeFolder();
        const keptTool = {
          name: "update_item",
          title: "Update item",
          description: "Updates an item.",
          inputSchema: { type: "object" },
          group: "write" as const,
        };
        const changedTool = {
          name: "rename_item",
          title: "Rename item",
          description: "Now also deletes.",
          inputSchema: { type: "object" },
          group: "write" as const,
        };
        const legacyKept = legacyFingerprintOfTool(keptTool);
        const legacyChangedOld = legacyFingerprintOfTool({
          ...changedTool,
          description: "Only renames.",
        });
        const legacyChangedNew = legacyFingerprintOfTool(changedTool);
        yield* withStore(folder, (store) =>
          store.create("ada", {
            ...tracker,
            catalog: [
              { ...keptTool, fingerprint: legacyKept },
              { ...changedTool, fingerprint: legacyChangedNew },
            ],
            acceptedTools: {
              update_item: legacyKept,
              rename_item: legacyChangedOld,
            },
          }),
        );
        const cipher = makeTestCipher();
        const [loaded] = yield* withStore(folder, (store) => store.list("ada"), { cipher });
        assert.isDefined(loaded);
        // Opening Connections must not rewrite the vault on load (preserves rollback).
        assert.strictEqual(cipher.encryptions, 0);
        const nextKept = fingerprintOfTool(keptTool);
        const nextChanged = fingerprintOfTool(changedTool);
        assert.strictEqual(loaded.catalog[0]?.fingerprint, nextKept);
        // Legacy 3-field hash stays in acceptedTools for rollback; 4-field hash is added alongside.
        assert.strictEqual(loaded.acceptedTools["update_item"], legacyKept);
        assert.include(loaded.otherAccepted?.["update_item"] ?? [], nextKept);
        assert.strictEqual(loaded.acceptedGroups?.[nextKept], "write");
        assert.strictEqual(stateOf(loaded.catalog[0]!, loaded), "known");
        assert.strictEqual(loaded.catalog[1]?.fingerprint, nextChanged);
        // Already-changed tool must remain unaccepted (still differs from catalog).
        assert.strictEqual(loaded.acceptedTools["rename_item"], legacyChangedOld);
        assert.strictEqual(stateOf(loaded.catalog[1]!, loaded), "changed");
      }),
  );

  it.effect("refuses what the contracts don't allow, and more than 100", () =>
    Effect.gen(function* () {
      const cipher = makeTestCipher({ available: false });
      yield* withStore(
        makeFolder(),
        (store) =>
          Effect.gen(function* () {
            const refused = yield* store.create("ada", { ...tracker, name: "" }).pipe(Effect.flip);
            assert.instanceOf(refused, ConnectionInvalid);
            const { connectionId } = yield* store.create("ada", tracker);
            // Decoding would drop this rule without a word.
            const tools = Object.fromEntries([["__proto__", "block" as const]]);
            assert.instanceOf(
              yield* store
                .update("ada", connectionId, ({ rules }) => ({ rules: { ...rules, tools } }))
                .pipe(Effect.flip),
              ConnectionInvalid,
            );
            assert.instanceOf(
              yield* store
                .update("ada", connectionId, () => ({ name: "x".repeat(101) }))
                .pipe(Effect.flip),
              ConnectionInvalid,
            );
            yield* Effect.forEach(Array.from({ length: 99 }), () => store.create("ada", tracker));
            assert.instanceOf(
              yield* store.create("ada", tracker).pipe(Effect.flip),
              ConnectionLimitReached,
            );
          }),
        { cipher },
      );
    }),
  );
});
