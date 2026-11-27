import {
  AccountId,
  AccountsView,
  type AccountsViewEncoded,
  maxPastedCodeLength,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { type AccountsChannel, IpcChannel } from "../../ipc.ts";
import { Accounts, notices } from "./Accounts.ts";
import { readSignInCode } from "./signInCode.ts";

/**
 * The main process's answers to the window's account requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Every argument it sends is decoded before use;
 * a bad one changes nothing. Every answer is the encoded `AccountsView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeView = Schema.encodeSync(AccountsView);
const decodeAccountId = Schema.decodeUnknownOption(AccountId);

export type AccountsIpcHandlers = Record<
  AccountsChannel,
  (input: unknown) => Effect.Effect<AccountsViewEncoded>
>;

export const makeAccountsIpcHandlers = Effect.gen(function* () {
  const accounts = yield* Accounts;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(
      Effect.andThen(accounts.view),
      // Every action reports its problems in the view, and the view holds
      // plain values, so a failure to encode it is a bug.
      Effect.map(encodeView),
    );

  const pasteSignInCode = (input: unknown) => {
    // `readSignInCode` checks the text with the shared `SignInCode` Schema
    // and decodes what the code holds.
    const code =
      typeof input === "string" && input.length <= maxPastedCodeLength
        ? readSignInCode(input)
        : undefined;
    return code === undefined
      ? accounts.showNotice(notices.notACode)
      : accounts.completeSignIn(code);
  };

  const signOut = (input: unknown) => {
    const accountId = decodeAccountId(input);
    return Option.isSome(accountId)
      ? accounts.signOut(accountId.value)
      : Effect.logWarning("The window asked to sign out an account id that is not valid.");
  };

  const handlers: AccountsIpcHandlers = {
    [IpcChannel.getAccounts]: () => answer(Effect.void),
    [IpcChannel.startSignIn]: () => answer(accounts.startSignIn),
    [IpcChannel.cancelSignIn]: () => answer(accounts.cancelSignIn),
    [IpcChannel.pasteSignInCode]: (input) => answer(pasteSignInCode(input)),
    [IpcChannel.checkAccounts]: () => answer(accounts.checkAccounts),
    [IpcChannel.signOut]: (input) => answer(signOut(input)),
  };
  return handlers;
});
