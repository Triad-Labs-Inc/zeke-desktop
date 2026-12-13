import { fetch as expoFetch } from "expo/fetch";
import * as Linking from "expo-linking";
import { createApiClient } from "../lib/apiClient.ts";
import { createAuthStore } from "../lib/authStore.ts";
import { openCacheDb } from "../lib/cacheDb.ts";
import type { SessionServices } from "../state/sessionController.ts";
import { reactNativeAppActivity } from "./appActivity.ts";
import { appConfig } from "./appConfig.ts";
import { openAuthSession } from "./browserAuth.ts";
import { expoCrypto } from "./expoCrypto.ts";
import { expoDocImageFiles } from "./docImageFiles.ts";
import { expoFilePlatform } from "./fileTransfer.ts";
import { pushPlatform } from "./expoNotifications.ts";
import { expoSecureStorage } from "./expoSecureStorage.ts";
import { openExpoSqliteDriver } from "./expoSqliteDriver.ts";
import { openDocWebSocket } from "./docWebSocket.ts";
import { openMobileWebSocket } from "./mobileWebSocket.ts";

/** Whether a request reads raw bytes: every JSON call says `accept: application/json`. */
const readsBytes = (init: RequestInit) => {
  const { headers } = init;
  return (
    typeof headers === "object" &&
    !Array.isArray(headers) &&
    !(headers instanceof Headers) &&
    headers["accept"] !== undefined &&
    headers["accept"] !== "application/json"
  );
};

/** The phone's services for the session controller. */
export const createAppServices = (): SessionServices => ({
  config: appConfig,
  api: createApiClient({
    serverOrigin: appConfig.serverOrigin,
    scheme: appConfig.scheme,
    // Raw bytes (a file's piece, a doc image's upload, and a doc image or
    // picture read) go through `expo/fetch`, which hands them to and from
    // iOS as they are; React Native's own `fetch` turns them into base64 on
    // the JS thread first. Every JSON call keeps React Native's `fetch`.
    fetch: (input, init) =>
      init.body instanceof Uint8Array || readsBytes(init)
        ? expoFetch(input, init)
        : fetch(input, init),
  }),
  authStore: createAuthStore(expoSecureStorage),
  openCache: async () => openCacheDb(await openExpoSqliteDriver()),
  crypto: expoCrypto,
  openAuthSession,
  links: {
    initialUrl: () => Linking.getInitialURL(),
    subscribe: (onUrl) => {
      const subscription = Linking.addEventListener("url", ({ url }) => onUrl(url));
      return () => subscription.remove();
    },
  },
  live: {
    openSocket: openMobileWebSocket,
    appActivity: reactNativeAppActivity,
    setTimer: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    random: Math.random,
  },
  openDocSocket: openDocWebSocket,
  now: Date.now,
  push: pushPlatform,
  files: expoFilePlatform,
  docImageFiles: expoDocImageFiles,
});
