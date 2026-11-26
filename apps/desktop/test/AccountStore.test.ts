import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  AccountNotFound,
  AccountStoreError,
  makeAccountStore,
} from "../src/main/accounts/AccountStore.ts";
import { makeFakeAccountStoreIo } from "./fakeAccountStoreIo.ts";

const ada = { id: "user-ada", email: "ada@example.test", name: "Ada" };
const grace = { id: "user-grace", email: "grace@example.test", name: "Grace" };

describe("AccountStore", () => {
  it.effect("starts empty when there is no file yet", () =>
    Effect.gen(function* () {
      const { io } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);
      assert.deepStrictEqual(yield* store.list, []);
    }),
  );

  it.effect("signing in a second person adds an account and keeps the first", () =>
    Effect.gen(function* () {
      const { io } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);

      const first = yield* store.save(ada, "token-ada");
      const second = yield* store.save(grace, "token-grace");

      assert.strictEqual(first.previousToken, undefined);
      assert.strictEqual(second.previousToken, undefined);
      assert.deepStrictEqual(yield* store.list, [
        { userId: "user-ada", email: "ada@example.test", name: "Ada" },
        { userId: "user-grace", email: "grace@example.test", name: "Grace" },
      ]);
      assert.strictEqual(yield* store.getToken("user-ada"), "token-ada");
      assert.strictEqual(yield* store.getToken("user-grace"), "token-grace");
    }),
  );

  it.effect("the same person signing in again replaces their token and returns the old one", () =>
    Effect.gen(function* () {
      const { io } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);

      yield* store.save(ada, "token-ada-1");
      yield* store.save(grace, "token-grace");
      const again = yield* store.save({ ...ada, name: "Ada L." }, "token-ada-2");

      assert.strictEqual(again.previousToken, "token-ada-1");
      assert.strictEqual(yield* store.getToken("user-ada"), "token-ada-2");
      const accounts = yield* store.list;
      assert.deepStrictEqual(
        accounts.map((account) => account.name),
        ["Ada L.", "Grace"],
      );
    }),
  );

  it.effect("removing one account leaves the others", () =>
    Effect.gen(function* () {
      const { io } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);
      yield* store.save(ada, "token-ada");
      yield* store.save(grace, "token-grace");

      yield* store.remove("user-ada");

      assert.deepStrictEqual(
        (yield* store.list).map((account) => account.userId),
        ["user-grace"],
      );
      assert.strictEqual(yield* store.getToken("user-grace"), "token-grace");
      const missing = yield* Effect.exit(store.getToken("user-ada"));
      assert.isTrue(Exit.isFailure(missing));
    }),
  );

  it.effect("fails with AccountNotFound for an unknown account", () =>
    Effect.gen(function* () {
      const { io } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);
      const error = yield* Effect.flip(store.remove("nobody"));
      assert.instanceOf(error, AccountNotFound);
    }),
  );

  it.effect("writes only encrypted tokens to the file, and reads them back in a new store", () =>
    Effect.gen(function* () {
      const { io, state } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);
      yield* store.save(ada, "secret-session-token");

      assert.isDefined(state.contents);
      assert.notInclude(state.contents ?? "", "secret-session-token");
      assert.include(state.contents ?? "", "ada@example.test");

      // A fresh store over the same file, as after an app restart.
      const reopened = yield* makeAccountStore(io);
      assert.strictEqual(yield* reopened.getToken("user-ada"), "secret-session-token");
    }),
  );

  it.effect("saves nothing when encryption is unavailable", () =>
    Effect.gen(function* () {
      const { io, state } = makeFakeAccountStoreIo();
      state.encryptionAvailable = false;
      const store = yield* makeAccountStore(io);

      const error = yield* Effect.flip(store.save(ada, "token-ada"));

      assert.instanceOf(error, AccountStoreError);
      assert.strictEqual(state.writes, 0);
      assert.isUndefined(state.contents);
    }),
  );

  it.effect("refuses a damaged file instead of overwriting it", () =>
    Effect.gen(function* () {
      const { io, state } = makeFakeAccountStoreIo("{ not json");
      const store = yield* makeAccountStore(io);

      const error = yield* Effect.flip(store.save(ada, "token-ada"));

      assert.instanceOf(error, AccountStoreError);
      assert.strictEqual(state.contents, "{ not json");
    }),
  );

  it.effect("two sign-ins finishing at the same time both end up in the file", () =>
    Effect.gen(function* () {
      const { io } = makeFakeAccountStoreIo();
      const store = yield* makeAccountStore(io);

      yield* Effect.all([store.save(ada, "token-ada"), store.save(grace, "token-grace")], {
        concurrency: "unbounded",
      });

      assert.strictEqual((yield* store.list).length, 2);
    }),
  );
});
