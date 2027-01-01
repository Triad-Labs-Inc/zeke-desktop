import { connectionLimits } from "@zeke/shared/connectionRules";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import { Clock, Context, Effect, Layer, Option, Redacted, Schema, Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import {
  ConnectionSignIn,
  type ConnectionSecrets,
  type ConnectionStoreFailed,
  type HeldConnection,
  openConnectionVault,
  SavedConnection,
} from "./connectionVault.ts";

/**
 * The apps and local tools a person connected, per Zeke account, with their
 * sign-ins. An owner-approved exception to "nothing of other services is kept
 * here": only main reads it, and a connection is used only in the workspaces it
 * names. Never for the logins of agent CLIs or GitHub, which stay with them.
 *
 * The changes of one account run one at a time, and each is on the disk before
 * its call returns: an app that replaces its refresh token makes the old one
 * useless, so the new one must be safe before anyone uses what came with it. A
 * change that could not be saved did not happen.
 */

export {
  ConnectionStoreFailed,
  type ConnectionSecrets,
  ConnectionSignIn,
} from "./connectionVault.ts";
export type { ConnectionCatalogTool } from "./connectionVault.ts";

/**
 * Who makes a change to the store. `note`: it is nothing that anybody goes by, such as when an app
 * was last used, so nobody hears of it.
 */
export const ChangeMadeBy = Context.Reference<"note" | "other">(
  "@zeke/desktop/ConnectionChangeMadeBy",
  { defaultValue: () => "other" },
);

export class ConnectionNotFound extends Schema.TaggedError<
  ConnectionNotFound,
  { readonly brand: unique symbol }
>()("ConnectionNotFound", { connectionId: Schema.String }) {}

/** The sign-in changed since it was read: signed in anew, refreshed or cleared. Read it again. */
export class ConnectionSignInReplaced extends Schema.TaggedError<
  ConnectionSignInReplaced,
  { readonly brand: unique symbol }
>()("ConnectionSignInReplaced", { connectionId: Schema.String }) {}

/** Something in it is not as the contracts say; never says what, as that may be secret. */
export class ConnectionInvalid extends Schema.TaggedError<
  ConnectionInvalid,
  { readonly brand: unique symbol }
>()("ConnectionInvalid", {}) {}

export class ConnectionLimitReached extends Schema.TaggedError<
  ConnectionLimitReached,
  { readonly brand: unique symbol }
>()("ConnectionLimitReached", {}) {}

/** The person signed out of the Zeke account while the app was being connected. */
export class ConnectionAccountGone extends Schema.TaggedError<
  ConnectionAccountGone,
  { readonly brand: unique symbol }
>()("ConnectionAccountGone", {}) {}

/** A connection for the rest of main. It says whether there is a sign-in, never which. */
export interface Connection extends SavedConnection {
  readonly isSignedIn: boolean;
}

export interface NewConnection extends Omit<
  SavedConnection,
  "connectionId" | "connectedAt" | "lastUsedAt" | "signInGeneration"
> {
  /** Made up before, for one that something was saved about already. */
  readonly connectionId?: string;
  readonly signIn: ConnectionSecrets | null;
}

/** Another `server` ends the sign-in, and the trust unless the change brings a new one. */
export type ConnectionChange = Partial<
  Omit<SavedConnection, "connectionId" | "connectedAt" | "signInGeneration">
>;

/** What a change puts in place of the sign-in; `null` forgets it, and missing leaves it alone. */
export interface ConnectionChangeWithSignIn extends ConnectionChange {
  readonly signIn?: ConnectionSecrets | null;
}

export interface ConnectionSignInState {
  readonly generation: number;
  readonly signIn: ConnectionSecrets | null;
}

export type ConnectionStoreChange =
  | {
      readonly kind: "created" | "updated" | "signed_in" | "signed_out" | "removed";
      readonly accountId: string;
      readonly connectionId: string;
    }
  | { readonly kind: "account_forgotten"; readonly accountId: string };

export interface ConnectionStoreService {
  /** Without a safe place for sign-ins (always on Linux) nothing is saved, and all end with the app. */
  readonly endsWithApp: boolean;
  /** In the order they were connected. */
  list(accountId: string): Effect.Effect<ReadonlyArray<Connection>, ConnectionStoreFailed>;
  get(
    accountId: string,
    connectionId: string,
  ): Effect.Effect<Connection, ConnectionNotFound | ConnectionStoreFailed>;
  create(
    accountId: string,
    connection: NewConnection,
  ): Effect.Effect<
    Connection,
    ConnectionAccountGone | ConnectionInvalid | ConnectionLimitReached | ConnectionStoreFailed
  >;
  /** `change` gets the connection as it is by then, so two changes at once both count. */
  update(
    accountId: string,
    connectionId: string,
    change: (current: Connection) => ConnectionChange,
  ): Effect.Effect<Connection, ConnectionInvalid | ConnectionNotFound | ConnectionStoreFailed>;
  /**
   * `update` with the sign-in in the same write: what a connection runs, the yes to it and the
   * values it gets go together, or none of them. Nothing is saved when `change` fails.
   */
  updateWithSignIn<E>(
    accountId: string,
    connectionId: string,
    change: (
      current: Connection,
      signIn: ConnectionSecrets | null,
    ) => Effect.Effect<ConnectionChangeWithSignIn, E>,
  ): Effect.Effect<Connection, E | ConnectionInvalid | ConnectionNotFound | ConnectionStoreFailed>;
  /** Answers the sign-in it had, for the app to forget, or `undefined` when it was gone already. */
  remove(
    accountId: string,
    connectionId: string,
  ): Effect.Effect<
    { readonly signIn: ConnectionSecrets | null } | undefined,
    ConnectionStoreFailed
  >;
  readSignIn(
    accountId: string,
    connectionId: string,
  ): Effect.Effect<ConnectionSignInState, ConnectionNotFound | ConnectionStoreFailed>;
  /** Answers the new generation. Refused unless the sign-in is still `expectedGeneration`. */
  saveSignIn(
    accountId: string,
    connectionId: string,
    expectedGeneration: number,
    signIn: ConnectionSecrets,
  ): Effect.Effect<
    number,
    ConnectionInvalid | ConnectionNotFound | ConnectionSignInReplaced | ConnectionStoreFailed
  >;
  /**
   * Forgets the sign-in and keeps the connection. With `expectedGeneration`, only that one: an app
   * that refused an old sign-in says nothing about a newer.
   */
  clearSignIn(
    accountId: string,
    connectionId: string,
    expectedGeneration?: number,
  ): Effect.Effect<void, ConnectionNotFound | ConnectionSignInReplaced | ConnectionStoreFailed>;
  /** Takes away every grant to a workspace that is not in `workspaceIds`. */
  keepWorkspaces(
    accountId: string,
    workspaceIds: ReadonlyArray<string>,
  ): Effect.Effect<void, ConnectionStoreFailed>;
  /**
   * Deletes all of the account's, set-aside files too, and takes no new one until
   * `allowAccount`: a sign-in to an app may still be under way. Gone from memory even when it fails.
   */
  forgetAccount(accountId: string): Effect.Effect<void, ConnectionStoreFailed>;
  /** The account is signed in (again). It stays forgotten while its old file can't be deleted. */
  allowAccount(accountId: string): Effect.Effect<void>;
  /**
   * Runs `follower` after every change that was saved, before the call that made it returns. It may
   * use the store, and must not wait for the network.
   */
  changes(follower: (change: ConnectionStoreChange) => Effect.Effect<void>): Effect.Effect<void>;
}

interface AccountEntry {
  readonly lock: Semaphore.Semaphore;
  /** `undefined` until it is read from the disk. */
  held: ReadonlyArray<HeldConnection> | undefined;
  isForgotten: boolean;
  /** Deleting its file failed, so an old one may still be there. */
  needsDelete: boolean;
}

const decodeSaved = Schema.decodeUnknownOption(SavedConnection);
const decodeSignIn = Schema.decodeUnknownOption(ConnectionSignIn);

const toConnection = ({ saved, signIn }: HeldConnection): Connection => ({
  ...saved,
  isSignedIn: signIn !== null,
});

/** As the file would give it back, so nothing works only until the app restarts. */
const asJson = (value: unknown): unknown => {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
};

const checked = <A>(decoded: Option.Option<A>): Effect.Effect<A, ConnectionInvalid> =>
  Option.isSome(decoded) ? Effect.succeed(decoded.value) : Effect.fail(new ConnectionInvalid());

/** The one name a decoded record silently drops: a tool blocked under it would not be. */
const lostName = "__proto__";

const hasLostName = (record: Readonly<Record<string, unknown>> | undefined) =>
  record !== undefined && Object.hasOwn(record, lostName);

const checkedSaved = (value: SavedConnection): Effect.Effect<SavedConnection, ConnectionInvalid> =>
  hasLostName(value.rules.tools) ||
  hasLostName(value.rules.byGroup?.read) ||
  hasLostName(value.rules.byGroup?.write) ||
  hasLostName(value.rules.byGroup?.delete) ||
  hasLostName(value.acceptedTools)
    ? Effect.fail(new ConnectionInvalid())
    : checked(decodeSaved(asJson(value)));

const checkedSignIn = (signIn: ConnectionSecrets) =>
  checked(decodeSignIn(asJson(Redacted.value(signIn)))).pipe(
    Effect.map((value) => Redacted.make(value)),
  );

interface Changed<A> {
  readonly result: A;
  /** Missing when nothing changed: then nothing is saved or told. */
  readonly next?: ReadonlyArray<HeldConnection>;
  readonly told?: ReadonlyArray<ConnectionStoreChange>;
}

const find = (
  held: ReadonlyArray<HeldConnection>,
  connectionId: string,
): Effect.Effect<HeldConnection, ConnectionNotFound> => {
  const found = held.find(({ saved }) => saved.connectionId === connectionId);
  return found === undefined
    ? Effect.fail(new ConnectionNotFound({ connectionId }))
    : Effect.succeed(found);
};

const replace = (held: ReadonlyArray<HeldConnection>, next: HeldConnection) =>
  held.map((one) => (one.saved.connectionId === next.saved.connectionId ? next : one));

/** The only way a sign-in changes, so its generation always goes up with it. */
const withSignIn = (
  { saved }: HeldConnection,
  signIn: ConnectionSecrets | null,
): HeldConnection => ({
  saved: { ...saved, signInGeneration: saved.signInGeneration + 1 },
  signIn,
});

const makeConnectionStore = Effect.gen(function* () {
  const vault = yield* openConnectionVault;
  const accounts = new Map<string, AccountEntry>();
  const followers: Array<(change: ConnectionStoreChange) => Effect.Effect<void>> = [];

  const entryOf = (accountId: string): AccountEntry => {
    const known = accounts.get(accountId);
    if (known !== undefined) {
      return known;
    }
    const entry = {
      lock: Semaphore.makeUnsafe(1),
      held: undefined,
      isForgotten: false,
      needsDelete: false,
    };
    accounts.set(accountId, entry);
    return entry;
  };

  const heldOf = (accountId: string, entry: AccountEntry) =>
    entry.held !== undefined
      ? Effect.succeed(entry.held)
      : vault.load(accountId).pipe(
          Effect.tap((held) =>
            Effect.sync(() => {
              entry.held = held;
            }),
          ),
        );

  /** Outside the account's lock, so a follower may use the store. */
  const tell = (changes: ReadonlyArray<ConnectionStoreChange>) =>
    Effect.forEach(
      changes,
      (change) => Effect.forEach([...followers], (follower) => follower(change), { discard: true }),
      { discard: true },
    );

  /** Not interruptible: a change that is on the disk is also in memory, and told. */
  const modify = <A, E>(
    accountId: string,
    work: (
      held: ReadonlyArray<HeldConnection>,
      entry: AccountEntry,
    ) => Effect.Effect<Changed<A>, E>,
  ): Effect.Effect<A, E | ConnectionStoreFailed> =>
    Effect.suspend(() => {
      const entry = entryOf(accountId);
      return entry.lock.withPermit(
        Effect.gen(function* () {
          const changed = yield* work(yield* heldOf(accountId, entry), entry);
          if (changed.next !== undefined) {
            yield* vault.save(accountId, changed.next);
            entry.held = changed.next;
          }
          return changed;
        }),
      );
    }).pipe(
      Effect.tap(({ told }) => tell(told ?? [])),
      Effect.map(({ result }) => result),
      Effect.uninterruptible,
    );

  const read = <A, E>(
    accountId: string,
    work: (held: ReadonlyArray<HeldConnection>) => Effect.Effect<A, E>,
  ) => modify(accountId, (held) => work(held).pipe(Effect.map((result) => ({ result }))));

  const changeSignIn = (
    accountId: string,
    connectionId: string,
    expectedGeneration: number | undefined,
    signIn: ConnectionSecrets | null,
  ) =>
    modify(accountId, (held) =>
      Effect.gen(function* () {
        const before = yield* find(held, connectionId);
        const { signInGeneration } = before.saved;
        if (expectedGeneration !== undefined && expectedGeneration !== signInGeneration) {
          return yield* new ConnectionSignInReplaced({ connectionId });
        }
        const next = withSignIn(before, signIn);
        const kind = signIn === null ? ("signed_out" as const) : ("signed_in" as const);
        return {
          result: next.saved.signInGeneration,
          next: replace(held, next),
          told: [{ kind, accountId, connectionId }],
        };
      }),
    );

  const updateWithSignIn: ConnectionStoreService["updateWithSignIn"] = (
    accountId,
    connectionId,
    change,
  ) =>
    modify(accountId, (held) =>
      Effect.gen(function* () {
        const before = yield* find(held, connectionId);
        const { signIn, ...changes } = yield* change(toConnection(before), before.signIn);
        const isOtherServer =
          changes.server !== undefined &&
          canonicalJsonStringify(changes.server) !== canonicalJsonStringify(before.saved.server);
        const { connectedAt, signInGeneration } = before.saved;
        const saved = yield* checkedSaved({
          ...before.saved,
          ...(isOtherServer ? { trust: null } : {}),
          ...changes,
          connectionId,
          connectedAt,
          signInGeneration,
        });
        if (
          signIn === undefined &&
          canonicalJsonStringify(saved) === canonicalJsonStringify(before.saved)
        ) {
          return { result: toConnection(before) };
        }
        const changed = { saved, signIn: before.signIn };
        const next =
          signIn !== undefined
            ? withSignIn(changed, signIn === null ? null : yield* checkedSignIn(signIn))
            : isOtherServer
              ? withSignIn(changed, null)
              : changed;
        return {
          result: toConnection(next),
          next: replace(held, next),
          told: [{ kind: "updated", accountId, connectionId }],
        };
      }),
    );

  const removeFile = (accountId: string, entry: AccountEntry) =>
    vault.remove(accountId).pipe(
      Effect.map(() => {
        entry.needsDelete = false;
      }),
    );

  const store: ConnectionStoreService = {
    endsWithApp: vault.endsWithApp,

    list: (accountId) => read(accountId, (held) => Effect.succeed(held.map(toConnection))),

    get: (accountId, connectionId) =>
      read(accountId, (held) => find(held, connectionId).pipe(Effect.map(toConnection))),

    create: (accountId, { signIn, ...connection }) =>
      modify(accountId, (held, entry) =>
        Effect.gen(function* () {
          if (entry.isForgotten) {
            return yield* new ConnectionAccountGone();
          }
          if (held.length >= connectionLimits.maxConnections) {
            return yield* new ConnectionLimitReached();
          }
          const saved = yield* checkedSaved({
            ...connection,
            connectionId: connection.connectionId ?? randomUUID(),
            connectedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
            lastUsedAt: null,
            signInGeneration: 0,
          });
          const next = { saved, signIn: signIn === null ? null : yield* checkedSignIn(signIn) };
          return {
            result: toConnection(next),
            next: [...held, next],
            told: [{ kind: "created", accountId, connectionId: saved.connectionId }],
          };
        }),
      ),

    update: (accountId, connectionId, change) =>
      updateWithSignIn(accountId, connectionId, (current) => Effect.sync(() => change(current))),

    updateWithSignIn,

    remove: (accountId, connectionId) =>
      modify(accountId, (held) => {
        const removed = held.find(({ saved }) => saved.connectionId === connectionId);
        return Effect.succeed(
          removed === undefined
            ? { result: undefined }
            : {
                result: { signIn: removed.signIn },
                next: held.filter((one) => one !== removed),
                told: [{ kind: "removed", accountId, connectionId }],
              },
        );
      }),

    readSignIn: (accountId, connectionId) =>
      read(accountId, (held) =>
        find(held, connectionId).pipe(
          Effect.map(({ saved, signIn }) => ({ generation: saved.signInGeneration, signIn })),
        ),
      ),

    saveSignIn: (accountId, connectionId, expectedGeneration, signIn) =>
      checkedSignIn(signIn).pipe(
        Effect.flatMap((value) => changeSignIn(accountId, connectionId, expectedGeneration, value)),
      ),

    clearSignIn: (accountId, connectionId, expectedGeneration) =>
      changeSignIn(accountId, connectionId, expectedGeneration, null).pipe(Effect.asVoid),

    keepWorkspaces: (accountId, workspaceIds) =>
      modify(accountId, (held) => {
        const told: Array<ConnectionStoreChange> = [];
        const next = held.map((one) => {
          const kept = one.saved.workspaceIds.filter((id) => workspaceIds.includes(id));
          if (kept.length === one.saved.workspaceIds.length) {
            return one;
          }
          told.push({ kind: "updated", accountId, connectionId: one.saved.connectionId });
          return { ...one, saved: { ...one.saved, workspaceIds: kept } };
        });
        return Effect.succeed(
          told.length === 0 ? { result: undefined } : { result: undefined, next, told },
        );
      }),

    forgetAccount: (accountId) =>
      Effect.gen(function* () {
        const entry = entryOf(accountId);
        const removed = yield* entry.lock.withPermit(
          Effect.suspend(() => {
            // First, so not even a file that can't be deleted leaves one in use.
            entry.held = [];
            entry.isForgotten = true;
            entry.needsDelete = true;
            return removeFile(accountId, entry);
          }).pipe(Effect.exit),
        );
        yield* tell([{ kind: "account_forgotten", accountId }]);
        yield* removed;
      }).pipe(Effect.uninterruptible),

    allowAccount: (accountId) =>
      Effect.suspend(() => {
        const entry = entryOf(accountId);
        return entry.lock.withPermit(
          Effect.suspend(() =>
            entry.needsDelete ? removeFile(accountId, entry) : Effect.void,
          ).pipe(
            Effect.map(() => {
              entry.isForgotten = false;
            }),
            Effect.catch(() =>
              Effect.logWarning("An account's old app connections still can't be deleted."),
            ),
          ),
        );
      }).pipe(Effect.uninterruptible),

    changes: (follower) =>
      Effect.sync(() => {
        followers.push(follower);
      }),
  };
  return store;
});

export class ConnectionStore extends Context.Service<ConnectionStore, ConnectionStoreService>()(
  "@zeke/desktop/ConnectionStore",
) {
  static readonly layer = Layer.effect(ConnectionStore, makeConnectionStore);
}
