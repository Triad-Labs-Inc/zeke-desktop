import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { AccountStoreIo } from "../src/main/accounts/AccountStore.ts";

/**
 * THROWAWAY first-days check helper, not product code.
 *
 * `AccountStoreIo` for Node scripts: a real file, and AES-256-GCM with a
 * random key that lives only as long as the script. It stands in for
 * Electron `safeStorage`, which needs Electron and the OS keychain.
 */
export const makeTestAccountStoreIo = (filePath: string): AccountStoreIo => {
  const key = randomBytes(32);
  return {
    readFile: async () => {
      try {
        return await readFile(filePath, "utf8");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      }
    },
    writeFile: (contents) => writeFile(filePath, contents, { encoding: "utf8", mode: 0o600 }),
    encrypt: (plainText) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt: (cipherText) => {
      const bytes = Buffer.from(cipherText);
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        "utf8",
      );
    },
  };
};
