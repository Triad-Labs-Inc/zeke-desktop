import type { AccountStatus } from "@zeke/shared";

/**
 * What the server last said about each session token the app holds, keyed
 * by the token rather than the account: an answer about a token the account
 * no longer holds then changes nothing anyone sees. Plain values and pure
 * functions; `Accounts` keeps them in one `Ref` and tells the window after
 * every change.
 *
 * Rules:
 *
 * - Only the latest check of a token counts: an answer applies while the
 *   token is still `checking` under that check's number.
 * - Forgetting a token (sign-out, a new sign-in replacing it, a 401) deletes
 *   its entry, which also cancels any check still out: a late answer never
 *   puts a forgotten token back.
 * - `wrong-account` (the token answered for someone else) sticks for the
 *   rest of the run, whatever answers later: such a token is never checked
 *   again or sent anywhere.
 */

export type TokenCheck =
  | { readonly status: "checking"; readonly check: number }
  | { readonly status: "signed-in" }
  | { readonly status: "unreachable" }
  | { readonly status: "wrong-account" };

export interface AccountChecks {
  readonly byToken: ReadonlyMap<string, TokenCheck>;
  /** The number of the last check started, to number the next one. */
  readonly lastCheck: number;
}

export const noChecks: AccountChecks = { byToken: new Map(), lastCheck: 0 };

const withEntry = (checks: AccountChecks, token: string, entry: TokenCheck): AccountChecks => ({
  ...checks,
  byToken: new Map(checks.byToken).set(token, entry),
});

export const isWrongAccount = (checks: AccountChecks, token: string) =>
  checks.byToken.get(token)?.status === "wrong-account";

/** Whether check number `check` is still the one `token` waits for. */
export const isLatestCheck = (checks: AccountChecks, token: string, check: number) => {
  const entry = checks.byToken.get(token);
  return entry?.status === "checking" && entry.check === check;
};

/**
 * Starts a check of each account's token, except tokens that answered for
 * someone else. Returns the started checks with their numbers.
 */
export const startChecks = <A extends { readonly token: string }>(
  checks: AccountChecks,
  accounts: ReadonlyArray<A>,
): readonly [ReadonlyArray<{ readonly account: A; readonly check: number }>, AccountChecks] => {
  const byToken = new Map(checks.byToken);
  let lastCheck = checks.lastCheck;
  const started: Array<{ readonly account: A; readonly check: number }> = [];
  for (const account of accounts) {
    if (isWrongAccount(checks, account.token)) {
      continue;
    }
    lastCheck += 1;
    byToken.set(account.token, { status: "checking", check: lastCheck });
    started.push({ account, check: lastCheck });
  }
  return [started, { byToken, lastCheck }];
};

/** Records the answer of check number `check`, if it is still the latest. */
export const finishCheck = (
  checks: AccountChecks,
  token: string,
  check: number,
  status: "signed-in" | "unreachable",
): AccountChecks => {
  return isLatestCheck(checks, token, check) ? withEntry(checks, token, { status }) : checks;
};

/** The token answered for someone else; it is not used again this run. */
export const markWrongAccount = (checks: AccountChecks, token: string): AccountChecks =>
  checks.byToken.has(token) ? withEntry(checks, token, { status: "wrong-account" }) : checks;

/** A new sign-in's token, confirmed by the server just now. */
export const markSignedIn = (checks: AccountChecks, token: string): AccountChecks =>
  withEntry(checks, token, { status: "signed-in" });

export const forget = (checks: AccountChecks, token: string | undefined): AccountChecks => {
  if (token === undefined || !checks.byToken.has(token)) {
    return checks;
  }
  const byToken = new Map(checks.byToken);
  byToken.delete(token);
  return { ...checks, byToken };
};

/**
 * An account's status from its token: signed out without one, or with one
 * that answered for someone else; otherwise what the server last said, or
 * `checking` until it answers.
 */
export const statusOf = (
  checks: AccountChecks,
  token: string | undefined,
  hasServer: boolean,
): AccountStatus => {
  if (token === undefined) {
    return "signed-out";
  }
  const entry = checks.byToken.get(token);
  if (entry === undefined) {
    return hasServer ? "checking" : "unreachable";
  }
  return entry.status === "wrong-account" ? "signed-out" : entry.status;
};
