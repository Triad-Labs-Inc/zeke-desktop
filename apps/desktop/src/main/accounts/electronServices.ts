import { BrowserWindow, type IpcMainInvokeEvent, safeStorage, shell } from "electron";
import { Effect, Layer } from "effect";
import { Buffer } from "node:buffer";
import { readFile, rename } from "node:fs/promises";
import { IpcChannel } from "../../ipc.ts";
import { AccountsListener, BrowserNotOpened, SystemBrowser } from "./Accounts.ts";
import { encodeView, isAppPage, type IpcSender } from "./accountsIpc.ts";
import {
  AccountFile,
  AccountFileFailed,
  isKeychainEncryption,
  TokenCipher,
  TokenCipherFailed,
} from "./AccountStore.ts";
import { writePrivateFile } from "./privateFile.ts";

/**
 * The Electron and Node implementations of the accounts services. This
 * module and `signInLinks.ts` are the only accounts modules that import
 * `electron`; tests provide their own services instead. `safeStorage`
 * works only once the app is ready, so these layers are built after
 * `app.whenReady()`. `sendToAppWindows` is exported for the workspaces, so
 * they need no Electron import of their own.
 */

/**
 * `safeStorage`'s asynchronous API: the macOS Keychain or Windows DPAPI.
 * (The synchronous functions are deprecated in Electron 45 and print
 * warnings.)
 *
 * On Linux it is never counted as available, because Electron cannot say
 * whether it encrypts with the secret store or with a fixed fallback key
 * (see `isKeychainEncryption`). The store then keeps tokens in memory only
 * and never calls `encrypt`.
 */
export const electronTokenCipher = Layer.succeed(
  TokenCipher,
  TokenCipher.of({
    isAvailable: Effect.promise(() => safeStorage.isAsyncEncryptionAvailable()).pipe(
      Effect.map((available) => isKeychainEncryption(process.platform, available)),
      Effect.orElseSucceed(() => false),
    ),
    encrypt: (plainText) =>
      Effect.tryPromise({
        try: () => safeStorage.encryptStringAsync(plainText),
        catch: () => new TokenCipherFailed({ operation: "encrypt" }),
      }).pipe(Effect.map((encrypted) => encrypted.toString("base64"))),
    decrypt: (encrypted) =>
      Effect.tryPromise({
        try: () => safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64")),
        catch: () => new TokenCipherFailed({ operation: "decrypt" }),
      }).pipe(
        Effect.map(({ result, shouldReEncrypt }) => ({ plainText: result, shouldReEncrypt })),
      ),
  }),
);

const isMissingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** The accounts file at `filePath`, in the app's user-data folder. */
export const electronAccountFile = (filePath: string) =>
  Layer.succeed(
    AccountFile,
    AccountFile.of({
      read: Effect.tryPromise({
        try: async () => {
          try {
            return await readFile(filePath, "utf8");
          } catch (error) {
            if (isMissingFile(error)) {
              return undefined;
            }
            throw error;
          }
        },
        catch: () => new AccountFileFailed({ operation: "read" }),
      }),
      write: (contents) =>
        Effect.tryPromise({
          try: () => writePrivateFile(filePath, contents),
          catch: () => new AccountFileFailed({ operation: "write" }),
        }),
      setAside: Effect.tryPromise({
        try: () => rename(filePath, `${filePath}.unreadable-${Date.now()}`),
        catch: () => new AccountFileFailed({ operation: "set-aside" }),
      }),
    }),
  );

/**
 * Opens the server's sign-in page in the default browser. Only `http:` and
 * `https:` addresses are opened; `Accounts` builds them from the server
 * address, never from the window or a link.
 */
export const electronSystemBrowser = Layer.succeed(
  SystemBrowser,
  SystemBrowser.of({
    open: (url) =>
      Effect.tryPromise({
        try: async () => {
          const { protocol } = new URL(url);
          if (protocol !== "https:" && protocol !== "http:") {
            throw new Error("Only web addresses open in the browser.");
          }
          await shell.openExternal(url, { activate: true });
        },
        catch: () => new BrowserNotOpened(),
      }),
  }),
);

/**
 * Sends `payload` on `channel` to the app's windows, only while a window's
 * main frame shows the app's own page (see `isAppPage`).
 */
export const sendToAppWindows = (appPageUrl: string, channel: string, payload: unknown) =>
  Effect.sync(() => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (isAppPage(window.webContents.mainFrame.url, appPageUrl)) {
        window.webContents.send(channel, payload);
      }
    }
  });

/** Sends every new accounts view to the app's windows. */
export const electronAccountsListener = (appPageUrl: string) =>
  Layer.succeed(
    AccountsListener,
    AccountsListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.accountsChanged, encodeView(view)),
    }),
  );

/**
 * What an IPC call says about its sender, for `isAppSender`: whether it
 * came from the main frame of one of the app's windows, and that frame's
 * address.
 */
export const ipcSenderOf = (event: IpcMainInvokeEvent): IpcSender => {
  const frame = event.senderFrame;
  const mainFrame = event.sender.mainFrame;
  return {
    isAppWindowMainFrame:
      frame !== null &&
      BrowserWindow.fromWebContents(event.sender) !== null &&
      frame.processId === mainFrame.processId &&
      frame.routingId === mainFrame.routingId,
    frameUrl: frame?.url,
  };
};
