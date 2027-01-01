import { Effect, Option, Redacted, Schema, Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import {
  ChangeMadeBy,
  type ConnectionSecrets,
  ConnectionNotFound,
  ConnectionSignInReplaced,
  type ConnectionStoreService,
} from "./ConnectionStore.ts";
import {
  type ConnectionRef,
  RemoteSignIn,
  SignInKeeper,
  SignInKeeperFailed,
  SignInReplaced,
} from "./remote/SignInKeeper.ts";

/**
 * Where `RemoteApps` finds and keeps sign-ins: in `ConnectionStore`, or, while the person is still
 * connecting, in memory alone.
 *
 * `RemoteApps` can only sign in to a connection, so a sign-in under way gets one that nobody else
 * knows of. It comes into the store whole, with its connection, or takes the old one's place, in
 * one write at the end. Until then there is nothing to list, to offer to an agent, or to find after
 * a crash, and the old sign-in of a connection that signs in again stays in use.
 */

const version = 1;
const decode = Schema.decodeUnknownOption(RemoteSignIn);

const toSecrets = (signIn: RemoteSignIn): ConnectionSecrets =>
  Redacted.make({ version, data: { ...signIn } });

/** `null` as well for one this version of Zeke can't read: the person signs in again. */
export const signInOf = (secrets: ConnectionSecrets | null): RemoteSignIn | null => {
  if (secrets === null) return null;
  const saved = Redacted.value(secrets);
  return saved.version === version ? Option.getOrNull(decode(saved.data)) : null;
};

/** An app may hand out the same token again. To revoke it with `old` would end `fresh` as well. */
export const sharesTokens = (old: ConnectionSecrets | null, fresh: ConnectionSecrets): boolean => {
  const before = signInOf(old)?.oauth;
  const after = signInOf(fresh)?.oauth;
  return (
    before !== undefined &&
    before !== null &&
    after !== undefined &&
    after !== null &&
    (before.accessToken === after.accessToken ||
      (before.refreshToken !== null && before.refreshToken === after.refreshToken))
  );
};

/** Where a sign-in was put in the end. */
export interface SavedSignIn<A> {
  readonly connectionId: string;
  readonly generation: number;
  readonly value: A;
}

export type ConnectionSignIns = ReturnType<typeof makeConnectionSignIns>;

export const makeConnectionSignIns = (store: ConnectionStoreService) => {
  /** Sign-ins that belong to no connection yet. */
  const held = new Map<
    string,
    { generation: number; signIn: RemoteSignIn | null; isEnding: boolean }
  >();
  /** Those that got one. A renewal that was under way still goes to its new place. */
  const passedOn = new Map<string, Omit<SavedSignIn<unknown>, "value">>();
  const heldLock = Semaphore.makeUnsafe(1);
  const withHeld = Semaphore.withPermit(heldLock);

  /**
   * Only ever a renewal, as a new sign-in is saved with its connection. It changes nothing that
   * anybody goes by, and a call that had to renew would hold itself back.
   */
  const saveInStore = (ref: ConnectionRef, expected: number, signIn: RemoteSignIn) =>
    store.saveSignIn(ref.accountId, ref.connectionId, expected, toSecrets(signIn)).pipe(
      Effect.provideService(ChangeMadeBy, "note"),
      Effect.asVoid,
      Effect.mapError((error) =>
        error instanceof ConnectionNotFound || error instanceof ConnectionSignInReplaced
          ? new SignInReplaced()
          : new SignInKeeperFailed(),
      ),
    );

  const keeper = SignInKeeper.of({
    read: ({ accountId, connectionId }) =>
      Effect.suspend(() => {
        if (held.has(connectionId) || passedOn.has(connectionId)) {
          // One that is just being passed on is no longer the attempt's to use, or to end.
          return withHeld(
            Effect.sync(() => {
              const { generation = 0, signIn = null } = held.get(connectionId) ?? {};
              return { generation, signIn };
            }),
          );
        }
        return store.readSignIn(accountId, connectionId).pipe(
          Effect.map(({ generation, signIn }) => ({ generation, signIn: signInOf(signIn) })),
          Effect.catchTags({
            ConnectionNotFound: () => Effect.succeed({ generation: 0, signIn: null }),
            ConnectionStoreFailed: () => Effect.fail(new SignInKeeperFailed()),
          }),
        );
      }),

    save: (ref, expected, signIn) =>
      Effect.suspend(() => {
        const { accountId, connectionId } = ref;
        if (!held.has(connectionId) && !passedOn.has(connectionId)) {
          return saveInStore(ref, expected, signIn);
        }
        return withHeld(
          Effect.suspend(() => {
            const attempt = held.get(connectionId);
            if (attempt !== undefined) {
              if (attempt.generation !== expected) return Effect.fail(new SignInReplaced());
              attempt.generation += 1;
              attempt.signIn = signIn;
              return Effect.void;
            }
            const place = passedOn.get(connectionId);
            return place === undefined
              ? Effect.fail(new SignInReplaced())
              : saveInStore(
                  { accountId, connectionId: place.connectionId },
                  place.generation,
                  signIn,
                );
          }),
        );
      }),

    clear: (ref, expected) =>
      Effect.suspend(() => {
        const { accountId, connectionId } = ref;
        if (passedOn.has(connectionId)) return Effect.void;
        const attempt = held.get(connectionId);
        if (attempt !== undefined) {
          if (expected !== undefined && expected !== attempt.generation) {
            return Effect.fail(new SignInReplaced());
          }
          attempt.generation += 1;
          attempt.signIn = null;
          return Effect.void;
        }
        return store.clearSignIn(accountId, connectionId, expected).pipe(
          Effect.catchTags({
            ConnectionNotFound: () =>
              expected === undefined ? Effect.void : Effect.fail(new SignInReplaced()),
            ConnectionSignInReplaced: () => Effect.fail(new SignInReplaced()),
            ConnectionStoreFailed: () => Effect.fail(new SignInKeeperFailed()),
          }),
        );
      }),
  });

  return {
    keeper,

    /** A place for a sign-in that is about to begin. */
    hold: (accountId: string): ConnectionRef => {
      const connectionId = `connecting-${randomUUID()}`;
      held.set(connectionId, { generation: 0, signIn: null, isEnding: false });
      return { accountId, connectionId };
    },

    isHeld: ({ connectionId }: ConnectionRef): boolean =>
      held.has(connectionId) || passedOn.has(connectionId),

    /**
     * Ends the attempt with `disconnect`, which stops it and revokes what is still held. First of
     * all nothing can be passed on any more, or a revoked sign-in could be.
     */
    end: <A, E>({ connectionId }: ConnectionRef, disconnect: Effect.Effect<A, E>) =>
      withHeld(
        Effect.sync(() => {
          const attempt = held.get(connectionId);
          if (attempt !== undefined) attempt.isEnding = true;
        }),
      ).pipe(
        Effect.andThen(disconnect),
        Effect.ensuring(Effect.sync(() => held.delete(connectionId))),
      ),

    /**
     * Has `save` put a held sign-in into the store. It stays held if that fails. Nobody can end or
     * renew the sign-in meanwhile, or a dead one could be saved.
     */
    passOn: <A, E>(
      ref: ConnectionRef,
      save: (signIn: ConnectionSecrets) => Effect.Effect<SavedSignIn<A>, E>,
    ): Effect.Effect<A, E | SignInReplaced> =>
      withHeld(
        Effect.gen(function* () {
          const attempt = held.get(ref.connectionId);
          if (attempt === undefined || attempt.isEnding || attempt.signIn === null) {
            return yield* new SignInReplaced();
          }
          const { value, connectionId, generation } = yield* save(toSecrets(attempt.signIn));
          held.delete(ref.connectionId);
          passedOn.set(ref.connectionId, { connectionId, generation });
          return value;
        }),
      ).pipe(Effect.uninterruptible),
  };
};
