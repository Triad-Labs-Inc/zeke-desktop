import { Schema } from "effect";

/**
 * The server path of the route that returns `CurrentUser`. The sign-in page
 * calls it, and the desktop app will call it too.
 */
export const currentUserPath = "/api/me";

/**
 * The signed-in person, as `GET /api/me` returns them. The request is signed
 * in with the browser's session cookie or with `Authorization: Bearer
 * <session token>`, as the desktop app sends it.
 */
export const CurrentUser = Schema.TaggedStruct("CurrentUser", {
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
});

export type CurrentUser = typeof CurrentUser.Type;

/**
 * The request carries no valid session: no credentials, or a token that is
 * unknown, expired or signed out. The server answers 401. The desktop app
 * should treat the account's token as no longer valid.
 */
export class NotSignedIn extends Schema.TaggedError<
  NotSignedIn,
  { readonly brand: unique symbol }
>()("NotSignedIn", { message: Schema.String }) {}

/**
 * The server cannot check sign-in: it has no database (a deployed stage
 * other than `prod`), or its database failed. The server answers 503. This says
 * nothing about the token, so the desktop app must keep it.
 */
export class SignInUnavailable extends Schema.TaggedError<
  SignInUnavailable,
  { readonly brand: unique symbol }
>()("SignInUnavailable", { message: Schema.String }) {}

/** The server path for self-service account deletion: `DELETE`. */
export const deleteAccountPath = "/api/me/account";

/** `DELETE /api/me/account`: confirms the account has been deleted and scrubbed. */
export const AccountDeleted = Schema.TaggedStruct("AccountDeleted", {
  deletedAt: Schema.DateTimeUtcFromString,
});

export type AccountDeleted = typeof AccountDeleted.Type;

/**
 * The signed-in person still owns at least one workspace with other members,
 * so they must transfer ownership or delete those workspaces before deleting
 * their account. The server answers 409.
 */
export class AccountOwnsSharedWorkspace extends Schema.TaggedError<
  AccountOwnsSharedWorkspace,
  { readonly brand: unique symbol }
>()("AccountOwnsSharedWorkspace", {
  message: Schema.String,
  workspaceIds: Schema.Array(Schema.String),
}) {}
