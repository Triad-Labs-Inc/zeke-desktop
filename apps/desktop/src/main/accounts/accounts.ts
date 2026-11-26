import { ElectronTokenResponse } from "@zeke/shared";
import { Effect, Schema } from "effect";
import type { AccountStore } from "./AccountStore.ts";
import type { SignInClient } from "./desktopAuthClient.ts";
import type { ServerAuth } from "./serverAuth.ts";

/**
 * FIRST-DAYS CHECKS 9 and 10. What the window can ask for: sign in (which
 * adds an account), finish a sign-in from a return link or a pasted code,
 * ask the server who an account is, and sign one account out.
 */

/** Opening the browser or exchanging the code failed. */
export class SignInError extends Schema.TaggedError<SignInError>()("SignInError", {
  step: Schema.Literals(["open-browser", "exchange", "decode"]),
  cause: Schema.Defect(),
}) {}

const decodeTokenResponse = Schema.decodeUnknownEffect(ElectronTokenResponse);

export interface AccountsDependencies {
  readonly store: AccountStore;
  readonly serverAuth: ServerAuth;
  readonly signInClient: SignInClient;
  /** Tell the window that the account list changed. */
  readonly onAccountsChanged: () => void;
}

export const makeAccounts = ({
  store,
  serverAuth,
  signInClient,
  onAccountsChanged,
}: AccountsDependencies) => {
  /** Open the system browser at the server's sign-in page. */
  const startSignIn = Effect.tryPromise({
    try: () => signInClient.requestAuth(),
    catch: (cause) => new SignInError({ step: "open-browser", cause }),
  });

  /**
   * Exchange the code from the return link for a session and save it as an
   * account. A different person adds an account; the same person signing in
   * again replaces their token, and the replaced session is signed out.
   */
  const completeSignIn = Effect.fnUntraced(function* (code: string) {
    const result = yield* Effect.tryPromise({
      try: () => signInClient.authenticate({ token: code }),
      catch: (cause) => new SignInError({ step: "exchange", cause }),
    });
    if (result.error !== null) {
      return yield* new SignInError({
        step: "exchange",
        cause: result.error.message ?? `HTTP ${result.error.status}`,
      });
    }
    const session = yield* decodeTokenResponse(result.data).pipe(
      Effect.mapError((cause) => new SignInError({ step: "decode", cause })),
    );
    const { account, previousToken } = yield* store.save(session.user, session.token);
    if (previousToken !== undefined) {
      yield* serverAuth
        .signOut(previousToken)
        .pipe(
          Effect.catch((error) => Effect.logWarning("Could not end the replaced session", error)),
        );
    }
    onAccountsChanged();
    return account;
  });

  /** Ask the server, with this account's token only, whose session it is. */
  const whoAmI = Effect.fnUntraced(function* (userId: string) {
    const token = yield* store.getToken(userId);
    return yield* serverAuth.getSession(token);
  });

  /** End this account's session on the server, then forget it here. */
  const signOut = Effect.fnUntraced(function* (userId: string) {
    const token = yield* store.getToken(userId);
    yield* serverAuth.signOut(token);
    yield* store.remove(userId);
    onAccountsChanged();
  });

  return { list: store.list, startSignIn, completeSignIn, whoAmI, signOut };
};

export type Accounts = ReturnType<typeof makeAccounts>;
