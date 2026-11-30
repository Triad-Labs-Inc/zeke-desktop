import { Effect, Ref, type Scope } from "effect";
import type { Accounts, SignedInSession } from "../accounts/Accounts.ts";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  type TokenDoubts,
  tokenWorked,
} from "../tokenDoubts.ts";

/**
 * Which token `Attachments` uploads and removes with, by itself or at the
 * person's press. Only an account's `signed-in` token is used. A token the
 * server answered 401 for is not used again by itself until `Accounts`
 * confirms it again, once; refused again after that, only the person's
 * Try again uses it (the rule is `tokenDoubts.ts`, which the send queue
 * follows too). A token whose account is signing out
 * (`Accounts.beforeSignOut`) starts no upload and no sweep, since what
 * they record would go with the account's file; it is kept by token, so a
 * new sign-in of the account goes on.
 *
 * Nothing here logs: a token is a secret.
 */

export interface UploadTokens {
  /** The session to call with for `accountId`: `signed-in`, and not refused unless the person asked. */
  sessionFor(accountId: string, byPerson: boolean): Effect.Effect<SignedInSession | undefined>;
  /** Whether `token`'s account is signing out: nothing starts with it. */
  isSigningOut(token: string): boolean;
  /** `token`'s account is signing out (`Accounts.beforeSignOut`). */
  startSigningOut(token: string): void;
  /** Whether `token` was refused with a 401 and not confirmed again since. */
  isRefused(token: string): boolean;
  /**
   * The server answered 401 for `session`'s token: not used again by
   * itself until `Accounts` confirms it, which it asks unless the token is
   * doubted already.
   */
  refused(session: SignedInSession): Effect.Effect<void>;
  /** A call with `session`'s token succeeded: whatever was doubted of it is forgotten. */
  worked(session: SignedInSession): Effect.Effect<void>;
  /**
   * After the accounts changed, with the `signed-in` sessions now: a
   * refused token `Accounts` confirmed again goes on by itself, once.
   */
  followSignedIn(sessions: ReadonlyArray<SignedInSession>): Effect.Effect<void>;
}

export const makeUploadTokens = (
  accounts: Accounts["Service"],
  scope: Scope.Scope,
): Effect.Effect<UploadTokens> =>
  Effect.gen(function* () {
    // Tokens the server answered 401 for, not used again by themselves.
    const refusedTokens = new Set<string>();
    const tokenDoubts = yield* Ref.make<TokenDoubts>(noTokenDoubts);
    const signingOut = new Set<string>();

    return {
      sessionFor: (accountId, byPerson) =>
        Effect.map(accounts.signedInSessions, (sessions) => {
          const session = sessions.find((candidate) => candidate.accountId === accountId);
          return session === undefined || (!byPerson && refusedTokens.has(session.token))
            ? undefined
            : session;
        }),
      isSigningOut: (token) => signingOut.has(token),
      startSigningOut: (token) => {
        signingOut.add(token);
      },
      isRefused: (token) => refusedTokens.has(token),
      refused: (session) =>
        Effect.gen(function* () {
          const doubted = yield* Ref.modify(tokenDoubts, (doubts) => {
            const refusal = refusedOnSend(doubts, session.token);
            return [refusal.doubted, refusal.doubts] as const;
          });
          refusedTokens.add(session.token);
          if (!doubted) {
            yield* Effect.forkIn(accounts.checkAccounts, scope);
          }
        }),
      worked: (session) =>
        Effect.gen(function* () {
          refusedTokens.delete(session.token);
          yield* Ref.update(tokenDoubts, (doubts) => tokenWorked(doubts, session.token));
        }),
      followSignedIn: (sessions) =>
        Effect.gen(function* () {
          const signedIn = new Set(sessions.map((session) => session.token));
          const confirmed = yield* Ref.modify(tokenDoubts, (doubts) => {
            const followed = followRefusals(doubts, refusedTokens, signedIn);
            return [followed.confirmed, followed.doubts] as const;
          });
          for (const token of confirmed) {
            refusedTokens.delete(token);
          }
        }),
    };
  });
