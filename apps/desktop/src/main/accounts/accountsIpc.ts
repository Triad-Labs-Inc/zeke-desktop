import {
  AccountId,
  AccountsView,
  type AccountsViewEncoded,
  maxPastedCodeLength,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

/** What `ipcSenderOf` (in `electronServices.ts`) reports about the frame that sent an IPC call. */
export interface IpcSender {
  /** The call came from the main frame of one of the app's windows. */
  readonly isAppWindowMainFrame: boolean;
  /** That frame's address; `undefined` when the frame is gone. */
  readonly frameUrl: string | undefined;
}

/**
 * Whether a frame at `frameUrl` shows the app's own page, `appPageUrl`: the
 * dev server's address in development, the packaged `file:` page otherwise.
 * A `file:` page is compared as a file path, because Chromium and Node
 * write file URLs differently (a Windows drive letter's case, escaping).
 */
export const isAppPage = (
  frameUrl: string,
  appPageUrl: string,
  platform: NodeJS.Platform = process.platform,
) => {
  try {
    const frame = new URL(frameUrl);
    const app = new URL(appPageUrl);
    if (app.protocol !== "file:") {
      return frame.origin === app.origin;
    }
    if (frame.protocol !== "file:") {
      return false;
    }
    const windows = platform === "win32";
    const paths = windows ? path.win32 : path.posix;
    const filePath = (url: URL) => paths.resolve(fileURLToPath(url, { windows }));
    return windows
      ? filePath(frame).toLowerCase() === filePath(app).toLowerCase()
      : filePath(frame) === filePath(app);
  } catch {
    return false;
  }
};

/**
 * Whether an account call may be answered. Only our own page, in the main
 * frame of our own window, may ask: should anything else ever load in a
 * window or a frame (a bug, or a page that slips past the navigation
 * guard), it gets no account actions.
 */
export const isAppSender = (
  sender: IpcSender,
  appPageUrl: string,
  platform: NodeJS.Platform = process.platform,
) =>
  sender.isAppWindowMainFrame &&
  sender.frameUrl !== undefined &&
  isAppPage(sender.frameUrl, appPageUrl, platform);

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
