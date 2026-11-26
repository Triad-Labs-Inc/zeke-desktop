import { Schema } from "effect";

/**
 * What the desktop window may know about the accounts signed in on this
 * computer. The main process sends it over IPC; it never carries a session
 * token, which stays in the main process.
 *
 * - `signed-in`: the server confirmed the account.
 * - `checking`: the app is asking the server right now.
 * - `unreachable`: the server could not answer; the account keeps its token.
 * - `signed-out`: the server said the account is no longer signed in, or
 *   this computer can no longer read its token. It needs a new sign-in.
 */
export const AccountStatus = Schema.Literals([
  "signed-in",
  "checking",
  "unreachable",
  "signed-out",
]);

export type AccountStatus = typeof AccountStatus.Type;

/** One account, as the window shows it. */
export const AccountView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  status: AccountStatus,
});

export type AccountView = typeof AccountView.Type;

/**
 * Where a sign-in through the browser stands.
 *
 * - `idle`: none is in progress.
 * - `waiting`: the browser was opened; the app waits for the code.
 * - `finishing`: the app is exchanging the code with the server.
 */
export const SignInProgress = Schema.Literals(["idle", "waiting", "finishing"]);

export type SignInProgress = typeof SignInProgress.Type;

/**
 * Everything the window needs to draw sign-in and accounts. The main
 * process sends a fresh one after every change.
 */
export const AccountsView = Schema.TaggedStruct("AccountsView", {
  /** `none`: this copy of the app has no server to sign in to. */
  server: Schema.Literals(["configured", "none"]),
  /**
   * `false` when this computer offers no real encryption for saved
   * sign-ins: accounts then last only until the app quits.
   */
  remembersAccounts: Schema.Boolean,
  accounts: Schema.Array(AccountView),
  signIn: SignInProgress,
  /** The last problem, as a plain sentence for people, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type AccountsView = typeof AccountsView.Type;
export type AccountsViewEncoded = typeof AccountsView.Encoded;

/**
 * The code a person pastes from the sign-in page: base64url, with the `=`
 * padding Better Auth adds, and short. The window sends untrusted text, so
 * the main process decodes it with this before using it. The pasted text
 * may be longer, up to `maxPastedCodeLength` (in `desktopSignIn.ts`), for
 * the spaces around it.
 */
export const SignInCode = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
  Schema.isPattern(/^[A-Za-z0-9_-]+={0,2}$/),
);

/** An account id the window sends back: a Better Auth user id. */
export const AccountId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
);
