import * as Linking from "expo-linking";
import { createApiClient } from "../lib/apiClient.ts";
import { createAuthStore } from "../lib/authStore.ts";
import { openCacheDb } from "../lib/cacheDb.ts";
import type { SessionServices } from "../state/sessionController.ts";
import { appConfig } from "./appConfig.ts";
import { openAuthSession } from "./browserAuth.ts";
import { expoCrypto } from "./expoCrypto.ts";
import { expoSecureStorage } from "./expoSecureStorage.ts";
import { openExpoSqliteDriver } from "./expoSqliteDriver.ts";

/** The phone's services for the session controller. */
export const createAppServices = (): SessionServices => ({
  config: appConfig,
  api: createApiClient({
    serverOrigin: appConfig.serverOrigin,
    scheme: appConfig.scheme,
    fetch: (input, init) => fetch(input, init),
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
  now: Date.now,
});
