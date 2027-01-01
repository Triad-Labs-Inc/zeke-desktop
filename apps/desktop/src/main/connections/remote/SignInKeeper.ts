import { Context, type Effect, Schema } from "effect";

/**
 * What the remote client needs of the place that keeps sign-ins. The encrypted
 * store implements it; nothing here says how or where they are kept.
 */

/** Everything needed to use, renew and end one sign-in. All of it stays in main. */
export const RemoteSignIn = Schema.Struct({
  /** Of this time the person signed in. A renewal keeps it. */
  signInId: Schema.String,
  serverUrl: Schema.String,
  /** `null` for an app that asks for no sign-in. */
  oauth: Schema.NullOr(
    Schema.Struct({
      issuer: Schema.String,
      /** Word for word as the app names itself: servers compare it as text. */
      resource: Schema.String,
      authorizationEndpoint: Schema.String,
      tokenEndpoint: Schema.String,
      revocationEndpoint: Schema.NullOr(Schema.String),
      tokenAuthMethods: Schema.Array(Schema.String),
      clientId: Schema.String,
      clientSecret: Schema.NullOr(Schema.String),
      clientAuthMethod: Schema.NullOr(Schema.String),
      accessToken: Schema.String,
      refreshToken: Schema.NullOr(Schema.String),
      /** When to ask for a new access token, a little before it ends; `null` when the app gave no time. */
      refreshAt: Schema.NullOr(Schema.Finite),
    }),
  ),
});
export type RemoteSignIn = typeof RemoteSignIn.Type;
export type OAuthSignIn = NonNullable<RemoteSignIn["oauth"]>;

export interface ConnectionRef {
  readonly accountId: string;
  readonly connectionId: string;
}

export interface KeptSignIn {
  /** Goes up by one with every save and every clear, so a connection never has the same one twice. */
  readonly generation: number;
  /** `null` when signed out, and for a connection that is gone. */
  readonly signIn: RemoteSignIn | null;
}

/** The sign-in was replaced or cleared since it was read, so nothing was changed. Read it again. */
export class SignInReplaced extends Schema.TaggedError<
  SignInReplaced,
  { readonly brand: unique symbol }
>()("SignInReplaced", {}) {}

export class SignInKeeperFailed extends Schema.TaggedError<
  SignInKeeperFailed,
  { readonly brand: unique symbol }
>()("SignInKeeperFailed", {}) {}

export class SignInKeeper extends Context.Service<
  SignInKeeper,
  {
    read(connection: ConnectionRef): Effect.Effect<KeptSignIn, SignInKeeperFailed>;
    /** Saves only over the generation `expected`, and is done only once a restart would find it. */
    save(
      connection: ConnectionRef,
      expected: number,
      signIn: RemoteSignIn,
    ): Effect.Effect<void, SignInReplaced | SignInKeeperFailed>;
    /** With `expected`, only that generation; otherwise whatever is there. */
    clear(
      connection: ConnectionRef,
      expected?: number,
    ): Effect.Effect<void, SignInReplaced | SignInKeeperFailed>;
  }
>()("@zeke/desktop/SignInKeeper") {}
