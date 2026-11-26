import type { AccountStoreIo } from "../src/main/accounts/AccountStore.ts";

/**
 * An in-memory stand-in for the accounts file and `safeStorage`. The fake
 * "encryption" marks the text and base64-encodes it, which is enough to show
 * that the token on disk is not the plain token.
 */
export const makeFakeAccountStoreIo = (initialContents?: string) => {
  const state = { contents: initialContents, writes: 0, encryptionAvailable: true };
  const io: AccountStoreIo = {
    readFile: async () => state.contents,
    writeFile: async (contents) => {
      state.contents = contents;
      state.writes += 1;
    },
    encrypt: (plainText) => {
      if (!state.encryptionAvailable) throw new Error("encryption unavailable");
      return new TextEncoder().encode(
        `fake-encrypted:${Buffer.from(plainText).toString("base64")}`,
      );
    },
    decrypt: (cipherText) => {
      const text = new TextDecoder().decode(cipherText);
      if (!text.startsWith("fake-encrypted:")) throw new Error("not encrypted by this fake");
      return Buffer.from(text.slice("fake-encrypted:".length), "base64").toString("utf8");
    },
  };
  return { io, state };
};
