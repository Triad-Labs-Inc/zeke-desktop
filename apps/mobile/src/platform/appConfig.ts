import Constants from "expo-constants";
import { mobileLinkScheme } from "@zeke/shared/desktopSignIn";
import { resolveAppConfig } from "../lib/appConfig.ts";

/**
 * This build's configuration. `EXPO_PUBLIC_ZEKE_SERVER_URL` is written into
 * the bundle when it is built, and only a development build reads it.
 */
const resolved = resolveAppConfig({
  scheme: Constants.expoConfig?.scheme ?? mobileLinkScheme.installed,
  serverUrl: process.env.EXPO_PUBLIC_ZEKE_SERVER_URL,
});

const version = Constants.expoConfig?.version;

export const appConfig = version === undefined ? resolved : { ...resolved, version };
