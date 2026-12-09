import * as SecureStore from "expo-secure-store";
import type { SecureStorage } from "../lib/authStore.ts";

/**
 * Keychain items readable after the first unlock since boot, so a later
 * background push can read them, and never copied to another device by a
 * backup or iCloud Keychain.
 */
const options: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export const expoSecureStorage: SecureStorage = {
  getItem: (key) => SecureStore.getItemAsync(key, options),
  setItem: (key, value) => SecureStore.setItemAsync(key, value, options),
  deleteItem: (key) => SecureStore.deleteItemAsync(key, options),
};
