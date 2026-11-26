import type { HealthReportEncoded } from "@zeke/shared";

/** IPC channel names shared by the main process and the preload script. */
export const IpcChannel = {
  getHealthReport: "health-report:get",
  listAccounts: "accounts:list",
  signIn: "accounts:sign-in",
  pasteSignInCode: "accounts:paste-sign-in-code",
  whoAmI: "accounts:who-am-i",
  signOut: "accounts:sign-out",
  /** Main to window: the account list changed (a sign-in finished). */
  accountsChanged: "accounts:changed",
} as const;

/**
 * A signed-in account as the window sees it. The session token stays in the
 * main process; the window never receives it.
 */
export interface AccountInfo {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
}

/** The answer to an account action: done, or a reason to show. */
export type ActionResult<A = undefined> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly reason: string };

/** What the server said about one account's session. */
export type WhoAmIAnswer =
  | { readonly signedIn: true; readonly user: AccountInfo; readonly expiresAt: string }
  | { readonly signedIn: false };

/** What the preload script exposes to the window as `window.zeke`. */
export interface ZekeApi {
  getHealthReport(): Promise<HealthReportEncoded>;
  listAccounts(): Promise<ActionResult<ReadonlyArray<AccountInfo>>>;
  /** Open the system browser to sign in; adds an account when it finishes. */
  signIn(): Promise<ActionResult>;
  /** Finish a sign-in with the code the sign-in page shows (development fallback). */
  pasteSignInCode(code: string): Promise<ActionResult<AccountInfo>>;
  /** Ask the server, with this account's token, who the account is. */
  whoAmI(userId: string): Promise<ActionResult<WhoAmIAnswer>>;
  signOut(userId: string): Promise<ActionResult>;
  /** Called whenever the account list changes; returns an unsubscribe function. */
  onAccountsChanged(listener: () => void): () => void;
}
