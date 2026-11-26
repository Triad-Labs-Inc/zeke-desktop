import { safeStorage } from "electron";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { AccountStoreIo } from "./AccountStore.ts";

/**
 * FIRST-DAYS CHECK (check 10). The real file and encryption functions for
 * `AccountStore`: a JSON file in the app's user-data folder, with each
 * session token encrypted by Electron `safeStorage` (the macOS Keychain, the
 * Windows DPAPI, or the Linux secret store).
 *
 * `safeStorage` works only after the app is ready; the store calls these
 * functions only when an account is saved or read.
 */

/** Refuse to save a token that would not really be encrypted. */
const assertRealEncryption = () => {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Encryption with the operating system's keychain is not available.");
  }
  // On Linux without a secret store, Electron falls back to a hard-coded
  // password ("basic_text"), which protects nothing.
  if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") {
    throw new Error("No Linux secret store found; refusing to store tokens without one.");
  }
};

const isMissingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export const electronAccountStoreIo = (filePath: string): AccountStoreIo => ({
  readFile: async () => {
    try {
      return await readFile(filePath, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  },
  writeFile: async (contents) => {
    // Write a temporary file and rename it over the old one, so a crash
    // mid-write never leaves half a file. Only this user may read it.
    const temporaryPath = `${filePath}.tmp`;
    await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, filePath);
  },
  encrypt: (plainText) => {
    assertRealEncryption();
    return safeStorage.encryptString(plainText);
  },
  decrypt: (cipherText) => {
    assertRealEncryption();
    return safeStorage.decryptString(Buffer.from(cipherText));
  },
});
