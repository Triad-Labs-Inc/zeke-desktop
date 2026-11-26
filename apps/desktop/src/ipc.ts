import type { AccountsViewEncoded, HealthReportEncoded } from "@zeke/shared";

/** IPC channel names shared by the main process and the preload script. */
export const IpcChannel = {
  getHealthReport: "health-report:get",
  getAccounts: "accounts:get",
  startSignIn: "accounts:start-sign-in",
  cancelSignIn: "accounts:cancel-sign-in",
  pasteSignInCode: "accounts:paste-sign-in-code",
  checkAccounts: "accounts:check",
  signOut: "accounts:sign-out",
  /** Main to window: the accounts or the sign-in changed. */
  accountsChanged: "accounts:changed",
} as const;

/** The channels the window invokes for accounts; each answers with the new view. */
export type AccountsChannel = (typeof IpcChannel)[
  "getAccounts" | "startSignIn" | "cancelSignIn" | "pasteSignInCode" | "checkAccounts" | "signOut"];

export const accountsChannels: ReadonlyArray<AccountsChannel> = [
  IpcChannel.getAccounts,
  IpcChannel.startSignIn,
  IpcChannel.cancelSignIn,
  IpcChannel.pasteSignInCode,
  IpcChannel.checkAccounts,
  IpcChannel.signOut,
];

/**
 * What the preload script exposes to the window as `window.zeke`. Account
 * calls answer with the whole `AccountsView`, which never holds a token;
 * problems arrive in its `notice`.
 */
export interface ZekeApi {
  getHealthReport(): Promise<HealthReportEncoded>;
  getAccounts(): Promise<AccountsViewEncoded>;
  /** Opens the system browser at the sign-in page. */
  startSignIn(): Promise<AccountsViewEncoded>;
  cancelSignIn(): Promise<AccountsViewEncoded>;
  /** Finishes the pending sign-in with the code the sign-in page shows. */
  pasteSignInCode(code: string): Promise<AccountsViewEncoded>;
  /** Asks the server again about every account. */
  checkAccounts(): Promise<AccountsViewEncoded>;
  signOut(accountId: string): Promise<AccountsViewEncoded>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onAccountsChanged(listener: (view: AccountsViewEncoded) => void): () => void;
}
