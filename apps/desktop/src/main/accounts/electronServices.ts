import { AccountsView } from "@zeke/shared";
import { BrowserWindow, safeStorage, shell } from "electron";
import { Effect, Layer, Schema } from "effect";
import { Buffer } from "node:buffer";
import { readFile, rename, writeFile } from "node:fs/promises";
import { IpcChannel } from "../../ipc.ts";
import { AccountsListener, BrowserNotOpened, SystemBrowser } from "./Accounts.ts";
import { AccountFile, AccountFileFailed, TokenCipher, TokenCipherFailed } from "./AccountStore.ts";

/**
 * The Electron and Node implementations of the accounts services. This is
 * the only accounts module that imports `electron`; tests provide their own
 * services instead. `safeStorage` works only once the app is ready, so
 * these layers are built after `app.whenReady()`.
 */

/**
 * `safeStorage`'s asynchronous API: the macOS Keychain, Windows DPAPI, or a
 * Linux secret store. (The synchronous functions are deprecated in Electron
 * 45 and print warnings.)
 *
 * On Linux without a secret store Electron falls back to `basic_text`, a
 * key written in Electron's source, which protects nothing. That counts as
 * no encryption: the store then keeps tokens in memory only.
 */
export const electronTokenCipher = Layer.succeed(
  TokenCipher,
  TokenCipher.of({
    isAvailable: Effect.promise(() => safeStorage.isAsyncEncryptionAvailable()).pipe(
      Effect.map(
        (available) =>
          available &&
          !(
            process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text"
          ),
      ),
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
          // Write a temporary file and rename it over the old one, so a
          // crash mid-write never leaves half a file. Only this user may
          // read it.
          try: async () => {
            const temporaryPath = `${filePath}.tmp`;
            await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
            await rename(temporaryPath, filePath);
          },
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

const encodeView = Schema.encodeSync(AccountsView);

/** Sends every new view to the app's windows. */
export const electronAccountsListener = Layer.succeed(
  AccountsListener,
  AccountsListener.of({
    changed: (view) =>
      Effect.sync(() => {
        const encoded = encodeView(view);
        for (const window of BrowserWindow.getAllWindows()) {
          window.webContents.send(IpcChannel.accountsChanged, encoded);
        }
      }),
  }),
);
