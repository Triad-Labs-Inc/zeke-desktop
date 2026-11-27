import { safeStorage, shell } from "electron";
import { Effect, Layer } from "effect";
import { Buffer } from "node:buffer";
import { readFile, rename } from "node:fs/promises";
import { IpcChannel } from "../../ipc.ts";
import { AccountsListener, BrowserNotOpened, SystemBrowser } from "./Accounts.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { encodeView } from "./accountsIpc.ts";
import {
  AccountFile,
  AccountFileFailed,
  isKeychainEncryption,
  TokenCipher,
  TokenCipherFailed,
} from "./AccountStore.ts";
import { writePrivateFile } from "../privateFile.ts";

/**
 * The Electron and Node implementations of the accounts services. This
 * is the only accounts module that imports `electron` (the links are in
 * `src/main/appLinks.ts`); tests provide their own services instead. `safeStorage`
 * works only once the app is ready, so these layers are built after
 * `app.whenReady()`.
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
 * Opens an address with the system: the server's sign-in page, and links
 * in messages. Only `http:`, `https:` and `mailto:` addresses are opened.
 * `Accounts` builds the sign-in address from the server address, never
 * from the window or a link; `Messages` opens only what `safeLinkUrl`
 * allows. This is the app's one call to `shell.openExternal`.
 */
export const electronSystemBrowser = Layer.succeed(
  SystemBrowser,
  SystemBrowser.of({
    open: (url) =>
      Effect.tryPromise({
        try: async () => {
          const { protocol } = new URL(url);
          if (protocol !== "https:" && protocol !== "http:" && protocol !== "mailto:") {
            throw new Error("Only web and mail addresses open with the system.");
          }
          await shell.openExternal(url, { activate: true });
        },
        catch: () => new BrowserNotOpened(),
      }),
  }),
);

/** Sends every new accounts view to the app's windows. */
export const electronAccountsListener = (appPageUrl: string) =>
  Layer.succeed(
    AccountsListener,
    AccountsListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.accountsChanged, encodeView(view)),
    }),
  );
