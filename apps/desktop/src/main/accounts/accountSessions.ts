import type { AccountStatus } from "@zeke/shared";
import { Effect } from "effect";
import { ServerUnreachable } from "../ServerApi.ts";
import type { Accounts, SignedInSession } from "./Accounts.ts";

/**
 * What the services that call the server with an account's token
 * (`Workspaces`, `Members`, `Join`) share: finding the account's session
 * for an action, and the sentences people read when there is none or the
 * server cannot be reached. It depends only on `Accounts`, which those
 * services follow.
 */

/** What people read when an account's action cannot be sent or answered. */
export const sessionNotices = {
  unreachable: "Zeke could not reach the server. Check your connection, then try again.",
  signInAgain: "This account needs you to sign in again. Open Accounts to sign in.",
  notReady: "Zeke has not confirmed this account with the server yet. Try again in a moment.",
} as const;

/**
 * Whether the server has not confirmed the account yet: it is being
 * checked, or could not be reached. Its token is not used meanwhile.
 */
export const isUnconfirmed = (status: AccountStatus | undefined) =>
  status === "checking" || status === "unreachable";

/** The account's session, or the notice that says why it has none. */
export type SessionLookup =
  | { readonly found: true; readonly session: SignedInSession }
  | { readonly found: false; readonly notice: string };

/**
 * The account's session for an action: only a `signed-in` account has one.
 * Otherwise the notice says whether to wait for the check or to sign in
 * again.
 */
export const findSession = (
  accounts: Accounts["Service"],
  accountId: string,
): Effect.Effect<SessionLookup> =>
  Effect.gen(function* () {
    const session = (yield* accounts.signedInSessions).find(
      (candidate) => candidate.accountId === accountId,
    );
    if (session !== undefined) {
      return { found: true, session };
    }
    const account = (yield* accounts.view).accounts.find((candidate) => candidate.id === accountId);
    return {
      found: false,
      notice: isUnconfirmed(account?.status) ? sessionNotices.notReady : sessionNotices.signInAgain,
    };
  });

/**
 * Whether `session`'s token is still the token its account holds
 * (`Accounts.holdsToken`): an answer sent with it still speaks for the
 * person as they are now. A refusal sent with an older token (before a new
 * sign-in) says nothing about the newer session, which may have been given
 * access back; one sent with a token that answered for someone else is
 * never acted on. While the account's own token is being checked again it
 * is not `signed-in`, but it is still the account's, so its refusals count.
 */
export const isCurrentSession = (
  accounts: Accounts["Service"],
  session: SignedInSession,
): Effect.Effect<boolean> => accounts.holdsToken(session);

/** A failed server call, for the log: its reason or its name. Never a token or a body. */
export const describeFailure = (failure: { readonly name: string } | ServerUnreachable) =>
  failure instanceof ServerUnreachable ? failure.reason : failure.name;
