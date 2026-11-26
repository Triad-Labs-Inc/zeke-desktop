import { AccountId, AccountsView, type AccountsViewEncoded } from "@zeke/shared";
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

const encodeView = Schema.encodeEffect(AccountsView);
const decodeAccountId = Schema.decodeUnknownOption(AccountId);

/** Longer pasted text is refused before it is even trimmed. */
const maxPastedLength = 2048;

export type AccountsIpcHandlers = Record<
  AccountsChannel,
  (input: unknown) => Effect.Effect<AccountsViewEncoded>
>;

/** What `index.ts` learns about the frame that sent an IPC call. */
export interface IpcSender {
  /** The call came from the main frame of one of the app's windows. */
  readonly isAppWindowMainFrame: boolean;
  /** That frame's address; `undefined` when the frame is gone. */
  readonly frameUrl: string | undefined;
}

/**
 * Whether an account call may be answered. Only our own page, in the main
 * frame of our own window, may ask: should anything else ever load in a
 * window or a frame (a bug, or a page that slips past the navigation
 * guard), it gets no account actions. `appPageUrl` is the page the window
 * loads: the dev server's address in development, the packaged `file:`
 * page otherwise.
 */
export const isAppSender = (sender: IpcSender, appPageUrl: string) => {
  if (!sender.isAppWindowMainFrame || sender.frameUrl === undefined) {
    return false;
  }
  try {
    const frame = new URL(sender.frameUrl);
    const app = new URL(appPageUrl);
    // Any `file:` origin is the same opaque "null", so compare the path.
    return app.protocol === "file:"
      ? frame.protocol === "file:" && frame.pathname === app.pathname
      : frame.origin === app.origin;
  } catch {
    return false;
  }
};

export const makeAccountsIpcHandlers = Effect.gen(function* () {
  const accounts = yield* Accounts;

  const answer = <E>(action: Effect.Effect<void, E>) =>
    action.pipe(
      Effect.andThen(accounts.view),
      Effect.flatMap(encodeView),
      // Every action reports its problems in the view, and the view holds
      // plain values, so a failure here is a bug.
      Effect.orDie,
    );

  const pasteSignInCode = (input: unknown) => {
    // `readSignInCode` decodes the text with the shared `SignInCode` Schema.
    const code =
      typeof input === "string" && input.length <= maxPastedLength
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
