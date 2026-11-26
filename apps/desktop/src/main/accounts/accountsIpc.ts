import { ipcMain } from "electron";
import { Effect } from "effect";
import { type ActionResult, IpcChannel, type WhoAmIAnswer } from "../../ipc.ts";
import type { AccountNotFound, AccountStoreError } from "./AccountStore.ts";
import type { Accounts, SignInError } from "./accounts.ts";
import type { ServerAuthError } from "./serverAuth.ts";

/**
 * FIRST-DAYS CHECKS 9 and 10. Answers the window's account requests. Every
 * answer is an `ActionResult`, so a failure reaches the window as a short
 * reason, never as a token or a stack trace.
 */

type AccountsFailure = AccountStoreError | AccountNotFound | SignInError | ServerAuthError;

const failed = (reason: string) => Effect.succeed({ ok: false as const, reason });

/** Run an action and turn its result or failure into an `ActionResult`. */
const toActionResult = <A>(
  action: Effect.Effect<A, AccountsFailure>,
): Effect.Effect<ActionResult<A>> =>
  action.pipe(
    Effect.tapError((failure) => Effect.logWarning("Account action failed", failure)),
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catchTags({
      AccountNotFound: () => failed("That account is not signed in on this computer."),
      AccountStoreError: (failure) =>
        failed(`Could not ${failure.operation} the saved accounts: ${String(failure.cause)}`),
      SignInError: (failure) =>
        failed(`Sign-in failed (${failure.step}): ${String(failure.cause)}`),
      ServerAuthError: (failure) =>
        failed(
          `The server request ${failure.route} failed (${failure.step}): ${String(failure.cause)}`,
        ),
    }),
  );

/** The window is not trusted: check every argument it sends. */
const requireString = (value: unknown, name: string) =>
  typeof value === "string" && value.length > 0 && value.length < 4096
    ? Effect.succeed(value)
    : Effect.die(new Error(`Expected ${name} to be a non-empty string`));

export const registerAccountsIpc = (
  accounts: Accounts,
  runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>,
) => {
  ipcMain.handle(IpcChannel.listAccounts, () => runPromise(toActionResult(accounts.list)));

  ipcMain.handle(IpcChannel.signIn, () =>
    runPromise(toActionResult(accounts.startSignIn.pipe(Effect.as(undefined)))),
  );

  ipcMain.handle(IpcChannel.pasteSignInCode, (_event, code: unknown) =>
    runPromise(
      requireString(code, "code").pipe(
        Effect.flatMap((checked) => toActionResult(accounts.completeSignIn(checked.trim()))),
      ),
    ),
  );

  ipcMain.handle(IpcChannel.whoAmI, (_event, userId: unknown) =>
    runPromise(
      requireString(userId, "userId").pipe(
        Effect.flatMap((checked) =>
          toActionResult(
            accounts.whoAmI(checked).pipe(
              Effect.map((session): WhoAmIAnswer =>
                session === null
                  ? { signedIn: false }
                  : {
                      signedIn: true,
                      user: {
                        userId: session.user.id,
                        email: session.user.email,
                        name: session.user.name,
                      },
                      expiresAt: session.session.expiresAt,
                    },
              ),
            ),
          ),
        ),
      ),
    ),
  );

  ipcMain.handle(IpcChannel.signOut, (_event, userId: unknown) =>
    runPromise(
      requireString(userId, "userId").pipe(
        Effect.flatMap((checked) => toActionResult(accounts.signOut(checked))),
      ),
    ),
  );
};
