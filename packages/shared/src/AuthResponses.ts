import { Schema } from "effect";

/**
 * FIRST-DAYS CHECK: what Better Auth's routes return to the desktop app
 * during desktop sign-in. Better Auth returns more fields; decoding keeps
 * only the ones the desktop reads.
 */

/** The user fields the desktop reads. */
export const AuthUser = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  name: Schema.String,
});

export type AuthUser = typeof AuthUser.Type;

/** `POST /api/auth/electron/token`: the new session token and its user. */
export const ElectronTokenResponse = Schema.Struct({
  token: Schema.String,
  user: AuthUser,
});

export type ElectronTokenResponse = typeof ElectronTokenResponse.Type;

/** `GET /api/auth/get-session`: `null` when the token has no live session. */
export const GetSessionResponse = Schema.NullOr(
  Schema.Struct({
    user: AuthUser,
    session: Schema.Struct({ expiresAt: Schema.String }),
  }),
);

export type GetSessionResponse = typeof GetSessionResponse.Type;
