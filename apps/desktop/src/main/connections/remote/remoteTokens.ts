import { Clock, Effect, Schema, type Scope, Semaphore } from "effect";
import { problemOfSdk, renewed, revoke } from "./mcpSdk.ts";
import type { RemoteFetcher } from "./remoteFetch.ts";
import { makeSharedWork } from "./sharedWork.ts";
import {
  type ConnectionRef,
  type OAuthSignIn,
  type RemoteSignIn,
  type SignInKeeper,
  SignInKeeperFailed,
  SignInReplaced,
} from "./SignInKeeper.ts";

/** Why an app could not be used. Every one of these means that nothing was done there. */
export class RemoteAppFailed extends Schema.TaggedError<
  RemoteAppFailed,
  { readonly brand: unique symbol }
>()("RemoteAppFailed", {
  reason: Schema.Literals([
    "signed_out",
    /** Signed in to anew, since whoever asks was let through. */
    "other_sign_in",
    "unreachable",
    "address_refused",
    /** The app answered, and said no. */
    "refused",
    "too_large",
    "too_many_tools",
    "unreadable",
    /** This computer could not read or save the sign-in. */
    "not_kept",
  ]),
}) {}

export const appFailed = (reason: RemoteAppFailed["reason"]) => new RemoteAppFailed({ reason });

const revokeTimeoutMs = 5_000;

/** Tells the app to forget a sign-in. Nothing here depends on whether it does. */
export const tryToRevoke = (fetcher: RemoteFetcher, signIn: OAuthSignIn | null) =>
  signIn === null
    ? Effect.void
    : Effect.tryPromise((signal) =>
        revoke(fetcher, signIn, AbortSignal.any([signal, AbortSignal.timeout(revokeTimeoutMs)])),
      ).pipe(Effect.ignore);

/** The token the app just refused, `null` when none was. */
type Refused = { readonly token: string | null } | null;

const isUsable = ({ oauth }: RemoteSignIn, refused: Refused, now: number) =>
  (refused === null || (oauth?.accessToken ?? null) !== refused.token) &&
  (oauth === null ||
    // One that can't be renewed is good until the app refuses it.
    oauth.refreshToken === null ||
    oauth.refreshAt === null ||
    now < oauth.refreshAt);

/** A sign-in counts only for the address it was made for, even if the connection has another by now. */
export interface SignedInApp extends ConnectionRef {
  readonly serverUrl: string;
  /** The only sign-in that will do: another one may be to another account. */
  readonly signInId: string;
}

/** What a sign-in under way will replace: the one there when it began, however often we renew or clear it meanwhile. */
export interface SignInPlace {
  /** Not once `life` is over. What is not saved is revoked. `endOld` runs before anyone else can change the sign-in. */
  readonly save: (
    signIn: RemoteSignIn,
    life: AbortSignal,
    endOld: Effect.Effect<void>,
  ) => Effect.Effect<void, SignInReplaced | SignInKeeperFailed>;
}

interface Renewed {
  readonly connection: ConnectionRef;
  /** Of the sign-in that was renewed. */
  readonly generation: number;
  readonly signInId: string;
  readonly serverUrl: string;
  readonly oauth: OAuthSignIn;
}

/** The only one that changes what the keeper holds. */
export interface RemoteTokens {
  readonly placeFor: (
    connection: ConnectionRef,
  ) => Effect.Effect<SignInPlace, SignInKeeperFailed, Scope.Scope>;
  /** The access token to send now, `null` for an app without a sign-in. */
  readonly current: (app: SignedInApp) => Effect.Effect<string | null, RemoteAppFailed>;
  /** Another one, after the app refused `token`. */
  readonly afterRefusal: (
    app: SignedInApp,
    token: string | null,
  ) => Effect.Effect<string | null, RemoteAppFailed>;
  /** Deletes the sign-in, and then has the app forget all that still works there. */
  readonly clear: (connection: ConnectionRef) => Effect.Effect<void, SignInKeeperFailed>;
}

/** An app may hand out the same token again, which must then go on working. */
const sharesTokens = (one: OAuthSignIn, other: OAuthSignIn) =>
  one.accessToken === other.accessToken ||
  (one.refreshToken !== null && one.refreshToken === other.refreshToken);

const readFrom = (keeper: SignInKeeper["Service"]) => (app: SignedInApp) =>
  keeper.read(app).pipe(
    Effect.mapError(() => appFailed("not_kept")),
    Effect.flatMap(({ generation, signIn }) => {
      if (signIn === null || signIn.serverUrl !== app.serverUrl) {
        return Effect.fail(appFailed("signed_out"));
      }
      return app.signInId === signIn.signInId
        ? Effect.succeed({ generation, signIn })
        : Effect.fail(appFailed("other_sign_in"));
    }),
  );

/**
 * Access tokens, renewed ahead of their end. Servers hand out a new refresh
 * token each time and may end the whole sign-in when an old one comes back, so
 * there is one renewal at a time, and nobody uses its tokens before they are
 * saved. While saving fails they wait here, and each use tries to save them
 * first: the old refresh token is never sent again. If the app stops before
 * that, the old one is refused at the next start and the sign-in is cleared: the
 * person signs in again, and nothing goes round in circles.
 */
export const makeRemoteTokens = (
  keeper: SignInKeeper["Service"],
  fetcher: RemoteFetcher,
): Effect.Effect<RemoteTokens, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const read = readFrom(keeper);
    /** By generation, and for its sign-in alone, so nobody gets a token of one that took its place. */
    const shared = makeSharedWork<string | null, RemoteAppFailed>(scope);
    /** Changes go one by one, so each place knows its generation before the next one. Never held over a request. */
    const changing = yield* Semaphore.make(1);
    const places = new Set<{ readonly connectionId: string; generation: number }>();
    /** A change of ours to `generation`, which the places of its connection follow. */
    const change = <E>(connectionId: string, generation: number, work: Effect.Effect<void, E>) =>
      work.pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const place of places) {
              if (place.connectionId === connectionId && place.generation === generation) {
                place.generation = generation + 1;
              }
            }
          }),
        ),
        Effect.uninterruptible,
      );

    /** Renewed tokens that could not be saved. Read and changed under `changing` alone. */
    const unsaved = new Map<string, Renewed>();
    /** Unless one of `inUse` would end with it. */
    const revokeLater = (
      signIn: OAuthSignIn | null | undefined,
      inUse: ReadonlyArray<OAuthSignIn | null>,
    ) =>
      !signIn || inUse.some((used) => used !== null && sharesTokens(signIn, used))
        ? Effect.void
        : Effect.forkIn(tryToRevoke(fetcher, signIn), scope).pipe(Effect.asVoid);

    /** Under `changing`: all of a connection that still works at the app. */
    const liveOf = (connection: ConnectionRef) =>
      keeper.read(connection).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map((kept): ReadonlyArray<OAuthSignIn> => {
          const waiting = unsaved.get(connection.connectionId);
          // What waits was renewed from the one of its generation, whose tokens are used up.
          const isUsedUp = kept?.generation === waiting?.generation;
          return [waiting?.oauth, isUsedUp ? null : kept?.signIn?.oauth].filter(
            (oauth) => oauth !== null && oauth !== undefined,
          );
        }),
      );

    const placeFor: RemoteTokens["placeFor"] = (connection) =>
      Effect.acquireRelease(
        keeper.read(connection).pipe(
          Effect.map(({ generation }) => {
            const place = { connectionId: connection.connectionId, generation };
            places.add(place);
            return place;
          }),
          Semaphore.withPermit(changing),
        ),
        (place) => Effect.sync(() => places.delete(place)),
      ).pipe(
        Effect.map((place) => ({
          save: (signIn, life, endOld) =>
            Effect.gen(function* () {
              const live = yield* liveOf(connection);
              const save = life.aborted
                ? Effect.fail(new SignInReplaced())
                : keeper.save(connection, place.generation, signIn);
              yield* save.pipe(Effect.tapError(() => revokeLater(signIn.oauth, live)));
              unsaved.delete(place.connectionId);
              yield* endOld;
              yield* Effect.forEach(live, (old) => revokeLater(old, [signIn.oauth]), {
                discard: true,
              });
            }).pipe(Effect.uninterruptible, Semaphore.withPermit(changing)),
        })),
      );

    /**
     * Saves `fresh`, or else what waits. Renewals of an old and a new sign-in can end in any order,
     * so the one of the later generation counts, and the app is told to forget the other.
     */
    const keepNewest = (connectionId: string, fresh?: Renewed) =>
      Effect.suspend(() => {
        const waiting = unsaved.get(connectionId);
        unsaved.delete(connectionId);
        const isFreshNewest =
          fresh !== undefined && (waiting === undefined || waiting.generation <= fresh.generation);
        const [newest, older] = isFreshNewest ? [fresh, waiting] : [waiting, fresh];
        if (newest === undefined) {
          return Effect.void;
        }
        const { connection, generation, signInId, serverUrl, oauth } = newest;
        return revokeLater(older?.oauth, [oauth]).pipe(
          Effect.andThen(
            change(
              connectionId,
              generation,
              keeper.save(connection, generation, { signInId, serverUrl, oauth }),
            ),
          ),
          Effect.catchTags({
            SignInKeeperFailed: () =>
              Effect.suspend(() => {
                unsaved.set(connectionId, newest);
                return Effect.fail(appFailed("not_kept"));
              }),
            // Disconnected or signed in to anew. What the app gave out here would live on there.
            SignInReplaced: () =>
              Effect.flatMap(liveOf(connection), (live) => revokeLater(oauth, live)),
          }),
        );
      }).pipe(Effect.uninterruptible, Semaphore.withPermit(changing));

    const clear: RemoteTokens["clear"] = (connection) =>
      Effect.gen(function* () {
        const live = yield* liveOf(connection);
        // While it is still kept, it must go on working.
        yield* keeper.clear(connection).pipe(Effect.mapError(() => new SignInKeeperFailed()));
        unsaved.delete(connection.connectionId);
        yield* Effect.forEach(live, (old) => revokeLater(old, []), { discard: true });
      }).pipe(Effect.uninterruptible, Semaphore.withPermit(changing));

    yield* Effect.addFinalizer(() =>
      Effect.forEach([...unsaved.keys()], (id) => Effect.ignore(keepNewest(id)), {
        discard: true,
      }),
    );

    const newestToken = (app: SignedInApp) =>
      read(app).pipe(Effect.map(({ signIn }) => signIn.oauth?.accessToken ?? null));

    const signedOut = (app: SignedInApp, generation: number) =>
      change(app.connectionId, generation, keeper.clear(app, generation)).pipe(
        Semaphore.withPermit(changing),
        Effect.matchEffect({
          onSuccess: () => Effect.fail(appFailed("signed_out")),
          onFailure: (error) =>
            error instanceof SignInReplaced ? newestToken(app) : Effect.fail(appFailed("not_kept")),
        }),
      );

    const renew = (app: SignedInApp, expected: number, refused: Refused) =>
      Effect.gen(function* () {
        yield* keepNewest(app.connectionId);
        const { generation, signIn } = yield* read(app);
        const clock = yield* Clock.Clock;
        const now = () => clock.currentTimeMillisUnsafe();
        const { oauth, signInId, serverUrl } = signIn;
        // Someone else's renewal may have ended just before this one began.
        if (isUsable(signIn, refused, now())) {
          return oauth?.accessToken ?? null;
        }
        if (generation !== expected) {
          return yield* usable(app, refused);
        }
        const refreshToken = oauth?.refreshToken ?? null;
        if (oauth === null || refreshToken === null) {
          return yield* signedOut(app, generation);
        }
        const connection = { accountId: app.accountId, connectionId: app.connectionId };
        return yield* Effect.uninterruptibleMask((restore) =>
          restore(
            Effect.tryPromise({
              try: (signal) => renewed(fetcher, oauth, refreshToken, now, signal),
              catch: problemOfSdk,
            }),
          ).pipe(
            Effect.matchEffect({
              onSuccess: (fresh) =>
                keepNewest(app.connectionId, {
                  connection,
                  generation,
                  signInId,
                  serverUrl,
                  oauth: fresh,
                }).pipe(Effect.andThen(newestToken(app))),
              onFailure: (problem) => {
                switch (problem) {
                  case "grant_ended":
                    return signedOut(app, generation);
                  case "address_refused":
                    return Effect.fail(appFailed("address_refused"));
                  case "refused":
                    return Effect.fail(appFailed("refused"));
                  case "unreadable":
                  case "too_large":
                    return Effect.fail(appFailed("unreadable"));
                  default:
                    // The next use sends the same refresh token. If the app did renew and only its
                    // answer was lost, nobody has the new tokens, so a refusal loses nothing.
                    return Effect.fail(appFailed("unreachable"));
                }
              },
            }),
          ),
        );
      });

    const usable = (
      app: SignedInApp,
      refused: Refused,
    ): Effect.Effect<string | null, RemoteAppFailed> =>
      Effect.gen(function* () {
        const { generation, signIn } = yield* read(app);
        const now = yield* Clock.currentTimeMillis;
        if (!unsaved.has(app.connectionId) && isUsable(signIn, refused, now)) {
          return signIn.oauth?.accessToken ?? null;
        }
        return yield* shared(`${app.connectionId} ${generation}`, renew(app, generation, refused));
      });

    return {
      placeFor,
      current: (app) => usable(app, null),
      afterRefusal: (app, token) => usable(app, { token }),
      clear,
    };
  });
